import CorptieConversation
import CorptieClientCore
import AppKit
import SwiftUI

struct ProviderAccountsProjection: Decodable {
    let selectedAccountId: String?
    let accounts: [ProviderAccount]
    let sourceKinds: [String]
    let candidates: [ProviderCredentialSource]
    let activeLogin: ProviderAccountLogin?
}

struct ProviderAccount: Decodable, Identifiable {
    let id: String
    let name: String
    let accountLabel: String
    let state: String
    let origin: String?
    let runtimeDirectory: String
    let credentialPath: String
    let importedFrom: String?
    let sessionCount: Int
    let canSelect: Bool
    let canDelete: Bool
    let removesListingOnly: Bool?
    let canReauthorize: Bool
    var loginRequired: Bool?
    let deletionReason: String?

    var requiresLogin: Bool {
        loginRequired == true || ["needs_auth", "identity_changed", "interrupted_update"].contains(state)
    }

    var displayName: String {
        let alias = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let identity = accountLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let defaultNames = ["原有账号", "原有原生环境", "Codex 账号", "ChatGPT 账号", "API 凭证", "未验证账号"]
        let hasAlias = !alias.isEmpty && !defaultNames.contains(alias)
        if identity.contains("@") {
            return hasAlias && alias != identity ? "\(alias) · \(identity)" : identity
        }
        if hasAlias { return alias }
        return identity.isEmpty ? id : "\(identity) · \(id)"
    }

    @MainActor var status: String {
        switch state {
        case "ready": L10n("凭证已保存")
        case "external": L10n("由原生环境管理")
        case "signing_in": L10n("等待登录")
        case "identity_changed": L10n("凭证账号已变更")
        default: L10n("需要更新凭证")
        }
    }
}

struct ProviderAccountLogin: Decodable {
    let id: String
    let state: String
    let authUrl: URL?
    let message: String?
    let accountId: String?
}

/// Shared with the onboarding container so first run can import the machine's
/// default local sign-in without reimplementing the account response shape.
struct ProviderAccountResponse: Decodable {
    let accounts: ProviderAccountsProjection
    let flow: ProviderAccountLogin?
    let discovered: [DiscoveredAccountSource]?
    let accountId: String?
}

struct DiscoveredAccountSource: Decodable, Identifiable {
    let kind: String
    let path: String
    let label: String
    var id: String { "\(kind)|\(path)" }
}

struct ProviderAccountsView: View {
    let provider: FirstRunProvider
    let projection: ProviderAccountsProjection
    let draft: ProviderSettingsDraft
    let disabled: Bool
    /// Choosing (or importing) an account saves the shared draft and runs the
    /// background connection check. There is no manual "check" button.
    let accountChanged: () -> Void
    let updated: (FirstRunProvider) -> Void
    var compact = false

    var body: some View {
        ProviderAccountPicker(providerID: provider.id, compact: compact, initial: projection,
            initialSelection: draft.values[provider.id]?.accountId, disabled: disabled,
            missingAccount: !draft.hasSpecifiedAccount(provider.id),
            onSelect: { id in
                draft.edit(provider.id, accountId: id)
                accountChanged()
            }, onUpdate: { accounts in
                var row = provider
                row.accounts = accounts
                updated(row)
            })
    }
}

/// Onboarding owns a resident draft. Settings fetches local management details
/// only when the picker opens and stages selection in the engine catalog.
struct ProviderAccountPicker: View {
    let providerID: String
    var settings: ProviderSettingsState?
    var engine: ProviderEngine?
    var compact = false
    var initial: ProviderAccountsProjection?
    var initialSelection: String?
    var disabled = false
    var missingAccount = false
    var onSelect: ((String) -> Void)?
    var onUpdate: ((ProviderAccountsProjection) -> Void)?

    @State private var local: ProviderAccountsProjection?
    @State private var loading = false
    private var projection: ProviderAccountsProjection {
        initial ?? local ?? ProviderAccountsProjection(selectedAccountId: nil, accounts: [],
                                                         sourceKinds: [], candidates: [], activeLogin: nil)
    }

    private enum AddPage { case hidden, method, local }
    @State private var showsAccounts = false
    @State private var addPage = AddPage.hidden
    @State private var sources: [DiscoveredAccountSource] = []
    @State private var target: ProviderAccount?
    @State private var editing: String?
    @State private var name = ""
    @State private var busy = false
    @State private var error: String?
    @State private var deletion: ProviderAccount?
    @State private var showDelete = false
    @State private var showCustomSource = false

    private var selection: String? {
        if let settings, let engine { return settings.selection(engine).accountId }
        return initialSelection ?? projection.selectedAccountId
    }

    private var title: String {
        if let engine {
            return engine.accounts.first { $0.id == selection }?.name ?? L10n("请指定账号")
        }
        return projection.accounts.first { $0.id == selection }?.displayName ?? L10n("请指定账号")
    }

    private var isLocal: Bool {
        guard let settings else { return true }
        return settings.host?.isLocal == true && settings.section == .engines && !settings.offline
    }
    private var presentingFlow: Binding<Bool> {
        Binding(get: { settings != nil && addPage != .hidden }, set: { if !$0 { closeFlow() } })
    }

    private func closeFlow() {
        addPage = .hidden
        target = nil
        error = nil
    }

    /// Locally detected logins that have not been registered as accounts yet.
    private var availableLocalSources: [DiscoveredAccountSource] {
        guard settings == nil else { return [] }
        return sources.filter { source in
            !projection.accounts.contains { account in
                account.importedFrom == source.path || account.runtimeDirectory == source.path
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            accountList
            if settings == nil && addPage != .hidden { addFlow }
            if let login = projection.activeLogin { pendingLogin(login) }
            if settings == nil, let error { Text(error).font(.caption).foregroundStyle(.red) }
            if missingAccount {
                Label(L10n("尚未指定账号：请选择上方列表中的账号，或点击“添加账号”。"),
                      systemImage: "exclamationmark.circle")
                    .font(.caption).foregroundStyle(.orange)
            }
        }
        .alert(L10n("账号操作"), isPresented: Binding(
            get: { settings != nil && addPage == .hidden && error != nil }, set: { if !$0 { error = nil } }
        )) {
            Button(L10n("确定")) { error = nil }
        } message: { Text(error ?? "") }
        .sheet(isPresented: presentingFlow) {
            VStack(alignment: .leading, spacing: 10) {
                addFlow
                if let error { Text(error).font(.caption).foregroundStyle(.red) }
            }
            .padding(20).frame(width: 420)
            .interactiveDismissDisabled(busy)
            .confirmationDialog(L10n("指定凭证路径"), isPresented: $showCustomSource) { sourceChoices }
        }
        .task { if settings == nil { await detectLocalAccounts() } }
        .task(id: showsAccounts) {
            guard showsAccounts else { editing = nil; loading = false; return }
            guard settings != nil, isLocal else { return }
            loading = true
            defer { if !Task.isCancelled { loading = false } }
            do {
                let result: ProviderAccountsProjection = try await ClientHostProviderAccounts.list(
                    transport: CorptieAppEnvironment.backendTransport, provider: providerID)
                guard !Task.isCancelled, isLocal else { return }
                local = result
                error = nil
            } catch {
                guard !Task.isCancelled else { return }
                showsAccounts = false
                self.error = error.localizedDescription
            }
        }
        .task(id: projection.activeLogin?.id) { await pollLogin() }
        .confirmationDialog(L10n("删除此账号？"), isPresented: $showDelete, presenting: deletion) { account in
            Button(L10n(account.removesListingOnly == true ? "从列表移除" : "删除账号"), role: .destructive) {
                perform(.delete(account.id))
            }
        } message: { account in
            Text(L10n(account.removesListingOnly == true
                ? "只从 Corptie 的账号列表移除。官方登录凭证和已有会话的绑定会保留。"
                : "运行数据和原始凭证来源会保留。"))
        }
        .confirmationDialog(L10n("指定凭证路径"), isPresented: Binding(
            get: { settings == nil && showCustomSource }, set: { showCustomSource = $0 }
        )) { sourceChoices }
    }

    @ViewBuilder private var sourceChoices: some View {
        if projection.sourceKinds.contains("file") {
            Button(L10n("选择凭证文件…")) { chooseSource(kind: "file") }
        }
        if projection.sourceKinds.contains("directory") {
            Button(L10n("选择 Codex Home…")) { chooseSource(kind: "directory") }
        }
        if projection.sourceKinds.contains("keychain") {
            Button(L10n("按 Codex Home 从钥匙串读取…")) { chooseSource(kind: "keychain") }
        }
    }

    private var accountList: some View {
        ProviderSelectionDropdown(title: L10n("账号"), value: title,
            compact: compact, isPresented: $showsAccounts, showTitle: settings == nil,
            icon: settings == nil ? nil : "person.crop.circle",
            longList: projection.accounts.count > 6) {
            if settings != nil && local == nil {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 44)
            } else {
                accountRows.disabled(busy || loading)
            }
        }
        .accessibilityIdentifier("provider.account.list")
        .disabled(disabled || busy)
    }

    @ViewBuilder
    private var accountRows: some View {
        ForEach(projection.accounts) { account in
            accountRow(account)
            if settings == nil { Divider() }
        }
        if settings != nil && !projection.accounts.isEmpty { Divider() }
        ForEach(availableLocalSources) { source in
            localSourceRow(source)
            Divider()
        }
        Button {
            showsAccounts = false
            target = nil
            error = nil
            addPage = .method
        } label: {
            Label(L10n("添加账号"), systemImage: "plus")
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .padding(.vertical, compact ? 4 : 7)
        .disabled(projection.activeLogin != nil)
    }

    private func accountRow(_ account: ProviderAccount) -> some View {
        let chosen = account.id == selection
        let native = account.origin == "native" && projection.sourceKinds.contains("directory")
        let expired = account.requiresLogin
        let pending = projection.activeLogin != nil
        let label = engine?.accounts.first { $0.id == account.id }?.name ?? account.displayName
        return HStack(spacing: 5) {
            if editing == account.id {
                TextField(L10n("账号名称"), text: $name).onSubmit { rename(account) }
                Button(L10n("保存")) { rename(account) }.buttonStyle(.corptiePrimary)
                    .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button(L10n("取消")) { editing = nil }.buttonStyle(.corptieInline)
            } else {
                Button {
                    showsAccounts = false
                    if account.canSelect {
                        select(account.id)
                    } else if native {
                        target = nil
                        importSource(kind: "directory", path: account.runtimeDirectory)
                    }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark").opacity(chosen ? 1 : 0).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: label).lineLimit(1).truncationMode(.middle)
                            if settings == nil || native {
                                Text(originLabel(account)).font(.caption).foregroundStyle(.secondary)
                            }
                            if expired && !account.canReauthorize {
                                Text(L10n("需要更新凭证")).font(.caption).foregroundStyle(.secondary)
                            } else if account.state != "ready" && !expired {
                                Text(account.status).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 4)
                        if settings != nil && !expired {
                            if account.id == engine?.accountId {
                                Text(L10n("当前生效")).font(.caption).foregroundStyle(.secondary)
                            } else if chosen {
                                Text(L10n("待保存")).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .padding(6).contentShape(Rectangle())
                }
                .buttonStyle(.corptieRow(selected: chosen))
                .accessibilityAddTraits(chosen ? .isSelected : [])
                .help(label)
                .disabled(!account.canSelect && !native)
                if expired && account.canReauthorize {
                    Button {
                        showsAccounts = false
                        startLogin(account.id)
                    } label: {
                        Label(L10n("重新登录"), systemImage: "exclamationmark.triangle")
                    }
                    .buttonStyle(.corptieInline).fixedSize().disabled(pending)
                }
                Menu {
                    Button(L10n("改名")) { name = account.name; editing = account.id }
                    if account.canReauthorize {
                        Button(L10n("更新凭证…")) { showsAccounts = false; target = account; error = nil; addPage = .method }
                            .disabled(pending)
                    }
                    Divider()
                    Button(L10n("删除"), role: .destructive) {
                        showsAccounts = false
                        if account.canDelete { deletion = account; showDelete = true }
                        else { error = account.deletionReason ?? L10n("此账号暂时不能删除。") }
                    }
                    .disabled(chosen && engine?.accountId != account.id && settings != nil)
                } label: {
                    Image(systemName: "ellipsis").accessibilityLabel(L10n("账号操作") + " " + label)
                }
                .corptieIconMenuStyle().fixedSize()
            }
        }
    }

    private func localSourceRow(_ source: DiscoveredAccountSource) -> some View {
        Button {
            showsAccounts = false
            target = nil
            importSource(kind: source.kind, path: source.path)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "plus.circle")
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(source.label)
                    Text(L10n("本机已有登录 · 点按直接使用"))
                        .font(.caption).foregroundStyle(.secondary)
                    Text(source.path).font(.caption).foregroundStyle(.secondary)
                }
                Spacer(minLength: 4)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .padding(.vertical, compact ? 3 : 6)
    }

    @ViewBuilder private var addFlow: some View {
        VStack(alignment: .leading, spacing: 8) {
            if settings == nil { Divider() }
            HStack {
                Text(L10n(target == nil ? "添加账号" : "更新凭证"))
                    .font(.caption.weight(.semibold))
                Spacer()
                Button(L10n(settings == nil ? "收起" : "取消")) { closeFlow() }
                    .buttonStyle(.corptieInline)
            }
            if let target { Text(verbatim: target.displayName).font(.callout).lineLimit(2) }
            switch addPage {
            case .hidden:
                EmptyView()
            case .method:
                HStack(spacing: 12) {
                    Button(L10n("使用本机已有登录")) {
                        perform(.discover) { result in
                            sources = result.discovered ?? []
                            addPage = .local
                        }
                    }
                    .buttonStyle(.corptieAction)
                    Button(L10n("登录 Codex")) { startLogin(target?.id) }
                    .buttonStyle(.corptieAction)
                }
                if settings == nil {
                    Text(L10n("检测到的本机登录已直接列在上方，可点按使用；这里用于指定其他路径或在 Corptie 内登录。"))
                        .font(.caption).foregroundStyle(.secondary)
                }
            case .local:
                if sources.isEmpty {
                    Text(L10n("未发现本机登录凭证。")).font(.caption).foregroundStyle(.secondary)
                } else {
                    ForEach(sources) { source in
                        Button {
                            importSource(kind: source.kind, path: source.path)
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(source.label)
                                Text(source.path).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        .buttonStyle(.corptieInline)
                    }
                }
                Button { showCustomSource = true } label: {
                    Label(L10n("指定路径…"), systemImage: "folder")
                }
                .buttonStyle(.corptieInline)
                Button(L10n("返回")) { addPage = .method }.buttonStyle(.corptieInline)
            }
        }
        .disabled(disabled || busy)
    }

    private func pendingLogin(_ login: ProviderAccountLogin) -> some View {
        HStack {
            ProgressView().controlSize(.small)
            Text(L10n("等待浏览器完成登录…"))
            Button(L10n("取消登录")) { perform(.cancelLogin(login.id)) }.buttonStyle(.corptieAction)
        }
        .font(.caption)
    }

    private func originLabel(_ account: ProviderAccount) -> String {
        switch account.origin {
        case "legacy": L10n("原有 Corptie 环境")
        case "native": L10n("本机已有登录 · 点按使用")
        case "imported": L10n("从本机导入")
        default: account.importedFrom == nil ? L10n("在 Corptie 中登录") : L10n("从本机导入")
        }
    }

    private func select(_ id: String) {
        guard id != selection, projection.accounts.contains(where: { $0.id == id && $0.canSelect }) else { return }
        if let settings, let engine {
            guard isLocal else { return }
            settings.stage(engine) { $0.accountId = id }
        } else {
            onSelect?(id)
        }
    }

    private func startLogin(_ id: String?) {
        perform(.login(accountID: id)) { _ in closeFlow() }
    }

    private func rename(_ account: ProviderAccount) {
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        perform(.rename(accountID: account.id, name: name)) { _ in editing = nil; showsAccounts = false }
    }

    private func chooseSource(kind: String) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = kind != "file"
        panel.canChooseFiles = kind == "file"
        panel.showsHiddenFiles = true
        if panel.runModal() == .OK, let url = panel.url { importSource(kind: kind, path: url.path) }
    }

    private func importSource(kind: String, path: String) {
        perform(.importSource(kind: kind, path: path, accountID: target?.id)) { _ in
            addPage = .hidden
            target = nil
            editing = nil
        }
    }

    private func apply(_ result: ProviderAccountResponse) {
        let id = result.accountId ?? result.flow?.accountId
        if let settings, let engine {
            guard isLocal else { return }
            local = result.accounts
            if result.flow?.state != "pending", result.discovered == nil {
                let added = result.accounts.accounts.first { $0.id == id && $0.canSelect }?.id
                settings.localAccountsChanged(for: engine.id, addedAccountID: added)
            }
        } else {
            if let id, id != selection, result.accounts.accounts.contains(where: { $0.id == id && $0.canSelect }) {
                onSelect?(id)
            }
            onUpdate?(result.accounts)
        }
        if let message = result.flow?.message { error = message }
    }

    /// Detecting local logins is a best-effort enhancement. A read-only preview
    /// backend rejects account operations, which must not surface an error on
    /// every provider card; the plus button remains the explicit fallback.
    private func detectLocalAccounts() async {
        do {
            let result: ProviderAccountResponse = try await FirstRunSetupAPI.account(providerID, .discover)
            sources = result.discovered ?? []
        } catch {
            sources = []
        }
    }

    private func pollLogin() async {
        guard let id = projection.activeLogin?.id else { return }
        while !Task.isCancelled {
            do {
                try await Task.sleep(for: .seconds(2))
                guard isLocal, projection.activeLogin?.id == id else { return }
                if busy { continue }
                let result: ProviderAccountResponse = try await FirstRunSetupAPI.account(providerID, .loginStatus(id))
                guard !Task.isCancelled, !busy, projection.activeLogin?.id == id else { continue }
                apply(result)
                if result.flow?.state != "pending" { return }
            } catch {
                ClientFailureDiagnostics.log(error, operation: "ProviderAccountsView." + #function)
                if !Task.isCancelled { self.error = error.localizedDescription }
                return
            }
        }
    }

    private func perform(_ action: ClientProviderAccountAction,
                         completed: @escaping (ProviderAccountResponse) -> Void = { _ in }) {
        guard isLocal, !busy, !disabled else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                let result: ProviderAccountResponse = try await FirstRunSetupAPI.account(providerID, action)
                guard isLocal else { return }
                apply(result)
                completed(result)
                if case .login = action, let url = result.flow?.authUrl, url.scheme == "https",
                   let host = url.host, host == "chatgpt.com" || host.hasSuffix(".openai.com"),
                   url.user == nil, url.password == nil {
                    if !NSWorkspace.shared.open(url) { error = L10n("无法打开官方登录页面，请取消后重试。") }
                }
            } catch {
                if settings != nil { showsAccounts = false }
                self.error = error.localizedDescription
            }
        }
    }
}
