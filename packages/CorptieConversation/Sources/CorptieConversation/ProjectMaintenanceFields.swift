import SwiftUI
import CorptieClientCore

/// Keep options attached to the precise folder and device that produced them.
/// A changed location is immediately unready, even before SwiftUI starts its task.
public struct ProjectGitCreationState {
    public struct Source: Hashable {
        let device: String
        let location: ClientProjectGitLocation
        public init(device: String, location: ClientProjectGitLocation) {
            self.device = device
            self.location = location
        }
    }

    fileprivate var source: Source?
    fileprivate var draft: ClientProjectMaintenanceDraft?
    fileprivate var legacy = false

    public init() {}

    init(source: Source, draft: ClientProjectMaintenanceDraft?) {
        self.source = source
        self.draft = draft
        legacy = draft == nil
    }

    public func defaultName(for source: Source?) -> String? {
        guard let source, source == self.source else { return nil }
        return draft?.options.defaultName
    }

    public func usesLegacyCreation(for source: Source?) -> Bool {
        source != nil && source == self.source && legacy
    }

    /// Keep the form row for loading, retry and unsupported hosts. Only a confirmed
    /// non-Git directory on the selected device has no fields to display.
    public func showsFields(for source: Source) -> Bool {
        guard self.source == source, let draft else { return true }
        return draft.options.git
    }

    public func isReady(for source: Source?) -> Bool {
        guard let source else { return true } // Server-managed project folder.
        guard self.source == source else { return false }
        if legacy { return true }
        guard let draft else { return false }
        return !draft.options.git || draft.maintenance != nil || draft.usesInitialBranch
    }

    public func maintenance(for source: Source?) -> ClientProjectMaintenance? {
        guard let source, source == self.source else { return nil }
        return draft?.maintenance
    }
}

private extension ClientProjectMaintenanceDraft {
    var usesInitialBranch: Bool {
        mode == .local && options.branches.isEmpty && options.maintenanceBranch == nil
            && options.remoteBranches.isEmpty
    }
}

public struct ProjectGitCreationFields: View {
    private let source: ProjectGitCreationState.Source
    @Binding private var state: ProjectGitCreationState
    private let api: @MainActor () async throws -> ClientProjectGitAPI
    @State private var failure: String?
    @State private var attempt = 0
    @State private var showingBranches = false
    private let compact: Bool

    public init(source: ProjectGitCreationState.Source, state: Binding<ProjectGitCreationState>,
                compact: Bool = false, api: @escaping @MainActor () async throws -> ClientProjectGitAPI) {
        self.source = source
        self.compact = compact
        _state = state
        self.api = api
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let failure {
                Text(failure).foregroundStyle(.red).textSelection(.enabled)
                let retry = Button { reload() } label: { Text("重新读取分支", bundle: .module) }
                if compact { retry.buttonStyle(.corptieAction) }
                else { retry.buttonStyle(.corptieActionRow) }
            } else if state.source != source {
                ProgressView { Text("正在读取仓库…", bundle: .module) }.controlSize(.small)
            } else if state.legacy {
                Text("此主机尚不支持维护分支，将沿用原有创建方式。", bundle: .module)
                    .font(.caption).foregroundStyle(.secondary)
            } else if let draft = Binding($state.draft), draft.wrappedValue.options.git {
                if compact {
                    let branch = state.maintenance(for: source)?.branch
                    Button { showingBranches = true } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.triangle.branch")
                            if let branch {
                                Text(verbatim: branch).lineLimit(1).truncationMode(.middle)
                            } else if draft.wrappedValue.usesInitialBranch {
                                Text("初始分支", bundle: .module)
                            } else {
                                Text("选择分支", bundle: .module)
                            }
                            Image(systemName: "chevron.down").font(.caption2).foregroundStyle(.secondary)
                        }.frame(height: 25)
                    }
                    .buttonStyle(.corptieAttribute)
                    .help(branch ?? String(localized: "维护分支", bundle: .module))
                    .conversationCard(isPresented: $showingBranches) {
                        editor(draft).frame(width: 390).padding(16)
                    }
                } else {
                    editor(draft)
                }
            }
        }
        .buttonStyle(.borderless)
        .task(id: LoadID(source: source, attempt: attempt)) {
            failure = nil
            // A Form row can be remounted while scrolling or returning from a picker.
            guard state.source != source else { return }
            state = .init()
            do {
                let result = try await api().maintenanceDraft(source.location)
                try Task.checkCancellation()
                state = .init(source: source, draft: result)
            } catch {
                guard !Task.isCancelled else { return }
                if ClientProjectGitAPI.isUnsupported(error) {
                    state = .init(source: source, draft: nil)
                } else {
                    failure = error.localizedDescription
                }
            }
        }
    }

    private func editor(_ draft: Binding<ClientProjectMaintenanceDraft>) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("维护分支", bundle: .module).font(.headline)
                Spacer()
                Button { reload() } label: { Text("重新读取分支", bundle: .module) }
                    .font(.caption).buttonStyle(.corptieInline)
            }
            if draft.wrappedValue.usesInitialBranch {
                Text("空仓库将使用初始分支。", bundle: .module).font(.caption)
            } else {
                ProjectMaintenanceFields(draft: draft, location: source.location, api: api)
            }
        }
    }

    private struct LoadID: Equatable {
        let source: ProjectGitCreationState.Source
        let attempt: Int
    }

    private func reload() {
        showingBranches = false
        state = .init()
        attempt += 1
    }
}

struct ProjectMaintenanceFields: View {
    @Binding var draft: ClientProjectMaintenanceDraft
    let location: ClientProjectGitLocation
    let api: @MainActor () async throws -> ClientProjectGitAPI
    @State private var refreshing: String?
    @State private var refreshError: String?
    @Environment(\.locale) private var locale

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Picker(selection: $draft.mode) {
                Text("本地", bundle: .module).tag(ClientProjectMaintenance.Mode.local)
                Text("跟踪", bundle: .module).tag(ClientProjectMaintenance.Mode.remote)
                Text("新建", bundle: .module).tag(ClientProjectMaintenance.Mode.create)
                Text("发布", bundle: .module).tag(ClientProjectMaintenance.Mode.publish)
            } label: { Text("分支来源", bundle: .module) }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("project.maintenance.mode")
            switch draft.mode {
            case .local:
                WorktreeTargetPicker(title: String(localized: "本地分支", bundle: .module, locale: locale),
                    choices: draft.options.branches, id: \.name, selection: $draft.local) { branch in
                    if branch.name == draft.options.maintenanceBranch {
                        return String(localized: "当前维护分支", bundle: .module, locale: locale)
                    }
                    if let owner = branch.owner {
                        return String(localized: "已绑定项目", bundle: .module, locale: locale) + " · " + owner
                    }
                    return branch.disabledReason
                }
                if draft.local.isEmpty {
                    Text("请选择未绑定的本地分支，或从已有分支新建。", bundle: .module).font(.caption)
                }
            case .remote:
                if !draft.options.remotes.isEmpty { refreshControl }
                if draft.trackingBranches.isEmpty {
                    Text("没有可跟踪的远端分支。", bundle: .module).font(.caption)
                } else {
                    WorktreeTargetPicker(title: String(localized: "远端分支", bundle: .module, locale: locale),
                        choices: draft.trackingBranches, id: \.self, selection: $draft.trackingRef)
                    branchField($draft.trackingName)
                }
            case .create, .publish:
                newBranch
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .disabled(refreshing != nil)
        .task(id: refreshing) {
            guard let remote = refreshing else { return }
            defer { refreshing = nil }
            do {
                var next = try await api().maintenanceDraft(location, refreshRemote: remote)
                try Task.checkCancellation()
                guard draft.remote == remote, next.options.remotes.contains(remote) else { return }
                next.mode = .remote
                next.remote = remote
                draft = next
            } catch {
                if !Task.isCancelled { refreshError = error.localizedDescription }
            }
        }
    }

    @ViewBuilder private var refreshControl: some View {
        HStack {
            WorktreeTargetPicker(title: String(localized: "远端", bundle: .module, locale: locale),
                choices: draft.options.remotes, id: \.self, selection: $draft.remote)
            Spacer()
            if refreshing == nil {
                Button {
                    refreshError = nil
                    draft.trackingRef = ""
                    refreshing = draft.remote
                } label: { Text("获取远端分支", bundle: .module) }
                    .accessibilityIdentifier("project.maintenance.fetch")
            } else {
                ProgressView().controlSize(.small)
            }
        }
        .onChange(of: draft.remote) { _, _ in draft.trackingRef = "" }
        if let refreshError { Text(refreshError).font(.caption).foregroundStyle(.red) }
    }

    @ViewBuilder private var newBranch: some View {
        if draft.options.branches.isEmpty {
            Text("没有可用的本地起点。", bundle: .module).font(.caption)
        } else {
            WorktreeTargetPicker(title: String(localized: "本地起点", bundle: .module, locale: locale),
                choices: draft.options.branches, id: \.name, selection: $draft.base) { branch in
                branch.owner == nil ? branch.disabledReason : nil
            }
            branchField($draft.newBranch)
            if draft.mode == .publish {
                if draft.options.remotes.isEmpty {
                    Text("此仓库没有远端。", bundle: .module).font(.caption)
                } else {
                    WorktreeTargetPicker(title: String(localized: "远端", bundle: .module, locale: locale),
                        choices: draft.options.remotes, id: \.self, selection: $draft.remote)
                    if draft.publishDestinationExists {
                        Text("远端已有同名分支，请改用跟踪或其他名称。", bundle: .module).font(.caption)
                    } else if ClientProjectMaintenanceDraft.isShortName(draft.newBranch) && !draft.isExisting(draft.newBranch) {
                        Toggle(isOn: $draft.confirmPublish) {
                            Text("确认将新分支发布到 \(draft.remote)/\(draft.newBranch)", bundle: .module)
                        }
                        .accessibilityIdentifier("project.maintenance.confirm-publish")
                    }
                }
            }
        }
    }

    @ViewBuilder private func branchField(_ name: Binding<String>) -> some View {
        TextField(text: name) { Text("新本地分支名", bundle: .module) }
            .autocorrectionDisabled()
            #if os(iOS)
            .textInputAutocapitalization(.never)
            #endif
            .accessibilityIdentifier("project.maintenance.branch")
        if draft.isExisting(name.wrappedValue) {
            Text("已有同名本地分支。", bundle: .module).font(.caption).foregroundStyle(.red)
        } else if !name.wrappedValue.isEmpty && !ClientProjectMaintenanceDraft.isShortName(name.wrappedValue) {
            Text("请输入有效的分支短名。", bundle: .module).font(.caption).foregroundStyle(.red)
        }
    }
}
