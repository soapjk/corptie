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
    let deletionReason: String?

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

/// The program and account controls share one closed row and transient choice list.
struct ProviderSelectionDropdown<Rows: View>: View {
    let title: String
    let value: String
    let compact: Bool
    @Binding var isPresented: Bool
    @ViewBuilder let rows: () -> Rows

    var body: some View {
        Button { isPresented.toggle() } label: {
            HStack(spacing: 10) {
                Text(title).font(.callout.weight(.semibold)).fixedSize(horizontal: true, vertical: false)
                Text(verbatim: value).lineLimit(1).truncationMode(.middle)
                Image(systemName: "chevron.down").font(.caption).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, compact ? 6 : 8)
            .background(Color.primary.opacity(0.025), in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.primary.opacity(0.10)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .accessibilityLabel(title)
        .accessibilityValue(value)
        .conversationCard(isPresented: $isPresented, above: true) {
            ViewThatFits(in: .vertical) {
                VStack(alignment: .leading, spacing: 0) { rows() }.fixedSize(horizontal: false, vertical: true)
                ScrollView { LazyVStack(alignment: .leading, spacing: 0) { rows() } }
                    .frame(height: 324)
            }
            .padding(8)
            .frame(width: 350)
            .frame(maxHeight: 340)
            .fixedSize(horizontal: false, vertical: true)
        }
    }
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

    private var selection: String { draft.values[provider.id]?.accountId ?? projection.selectedAccountId ?? "" }

    /// Locally detected logins that have not been registered as accounts yet.
    private var availableLocalSources: [DiscoveredAccountSource] {
        sources.filter { source in
            !projection.accounts.contains { account in
                account.importedFrom == source.path || account.runtimeDirectory == source.path
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            accountList
            if addPage != .hidden { addFlow }
            if let login = projection.activeLogin { pendingLogin(login) }
            if let error { Text(error).font(.caption).foregroundStyle(.red) }
            if !draft.hasSpecifiedAccount(provider.id) {
                Label(L10n("尚未指定账号：请选择上方列表中的账号，或点击“添加账号”。"),
                      systemImage: "exclamationmark.circle")
                    .font(.caption).foregroundStyle(.orange)
            }
        }
        .task { await detectLocalAccounts() }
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
        .confirmationDialog(L10n("指定凭证路径"), isPresented: $showCustomSource) {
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
    }

    private var accountList: some View {
        ProviderSelectionDropdown(title: L10n("账号"),
            value: projection.accounts.first { $0.id == selection }?.displayName ?? L10n("请指定账号"),
            compact: compact, isPresented: $showsAccounts) {
            accountRows
        }
        .accessibilityIdentifier("provider.account.list")
        .disabled(disabled || busy)
    }

    @ViewBuilder
    private var accountRows: some View {
            ForEach(projection.accounts) { account in
                accountRow(account)
                Divider()
            }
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
        HStack(spacing: 8) {
            Button {
                showsAccounts = false
                if account.canSelect {
                    select(account.id)
                } else if account.origin == "native", projection.sourceKinds.contains("directory") {
                    target = nil
                    importSource(kind: "directory", path: account.runtimeDirectory)
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: account.id == selection ? "checkmark.circle.fill" : "circle")
                        .foregroundStyle(account.id == selection ? Color.accentColor : Color.secondary)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        if editing == account.id {
                            TextField(L10n("账号名称"), text: $name).onSubmit { rename(account) }
                        } else {
                            Text(verbatim: account.displayName)
                        }
                        Text(originLabel(account)).font(.caption).foregroundStyle(.secondary)
                        if account.state != "ready" {
                            Text(account.status).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .disabled(!account.canSelect && !(account.origin == "native" && projection.sourceKinds.contains("directory")))
            if editing == account.id {
                Button(L10n("保存")) { rename(account) }.buttonStyle(.corptiePrimary)
                    .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button(L10n("取消")) { editing = nil }.buttonStyle(.corptieInline)
            } else {
                Menu {
                    Button(L10n("改名")) { name = account.name; editing = account.id }
                    if account.canReauthorize {
                        Button(L10n("更新凭证…")) { showsAccounts = false; target = account; error = nil; addPage = .method }
                    }
                    Button(L10n("删除"), role: .destructive) {
                        showsAccounts = false
                        if account.canDelete { deletion = account; showDelete = true }
                        else { error = account.deletionReason ?? L10n("此账号暂时不能删除。") }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle").accessibilityLabel(L10n("账号操作"))
                }
                .corptieIconMenuStyle()
                .fixedSize()
            }
        }
        .padding(.vertical, compact ? 3 : 6)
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
            Divider()
            HStack {
                Text(L10n(target == nil ? "添加账号" : "更新凭证"))
                    .font(.caption.weight(.semibold))
                Spacer()
                Button(L10n("收起")) { addPage = .hidden; target = nil; error = nil }
                    .buttonStyle(.corptieInline)
            }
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
                    Button(L10n("登录 Codex")) {
                        perform(.login(accountID: target?.id)) { _ in
                            addPage = .hidden
                            target = nil
                        }
                    }
                    .buttonStyle(.corptieAction)
                }
                Text(L10n("检测到的本机登录已直接列在上方，可点按使用；这里用于指定其他路径或在 Corptie 内登录。"))
                    .font(.caption).foregroundStyle(.secondary)
            case .local:
                if sources.isEmpty {
                    Text(L10n("未发现本机登录凭证。")).font(.caption).foregroundStyle(.secondary)
                } else {
                    ForEach(sources) { source in
                        Button {
                            target = nil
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
        // Both onboarding and settings stage the change in the same draft;
        // the shared automation then saves it and checks the connection.
        draft.edit(provider.id, accountId: id)
        accountChanged()
    }

    private func rename(_ account: ProviderAccount) {
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        perform(.rename(accountID: account.id, name: name)) { _ in editing = nil }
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
        let before = draft.values[provider.id]?.accountId
        // Importing a local login (or finishing a login) immediately stages
        // that account as the selected one; the shared save action commits it.
        if let id = result.accountId ?? result.flow?.accountId,
           result.accounts.accounts.contains(where: { $0.id == id && $0.canSelect }) {
            draft.edit(provider.id, accountId: id)
        }
        changed(result.accounts)
        if draft.values[provider.id]?.accountId != before { accountChanged() }
        if let message = result.flow?.message { error = message }
    }

    private func changed(_ accounts: ProviderAccountsProjection) {
        var row = provider
        row.accounts = accounts
        updated(row)
    }

    /// Detecting local logins is a best-effort enhancement. A read-only preview
    /// backend rejects account operations, which must not surface an error on
    /// every provider card; the plus button remains the explicit fallback.
    private func detectLocalAccounts() async {
        do {
            let result: ProviderAccountResponse = try await FirstRunSetupAPI.account(provider.id, .discover)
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
                if busy { continue }
                let result: ProviderAccountResponse = try await FirstRunSetupAPI.account(provider.id, .loginStatus(id))
                guard !Task.isCancelled else { return }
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
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                let result: ProviderAccountResponse = try await FirstRunSetupAPI.account(provider.id, action)
                apply(result)
                completed(result)
                if case .login = action, let url = result.flow?.authUrl, url.scheme == "https",
                   let host = url.host, host == "chatgpt.com" || host.hasSuffix(".openai.com"),
                   url.user == nil, url.password == nil {
                    if !NSWorkspace.shared.open(url) { error = L10n("无法打开官方登录页面，请取消后重试。") }
                }
            } catch { self.error = error.localizedDescription }
        }
    }
}
