import SwiftUI

enum ComposerModelPickerContext {
    case session(TaskSession)
    case draft(provider: String, select: (String, String) -> Void)

    var session: TaskSession? {
        if case .session(let value) = self { return value }
        return nil
    }

    var provider: String? {
        switch self {
        case .session(let session): session.external?.provider
        case .draft(let provider, _): provider
        }
    }
}

/// Browsing is local to the open popover. Only choosing a model changes the session.
struct ComposerProviderModelPicker<Options: View>: View {
    let context: ComposerModelPickerContext
    let activeModels: [CodexModel]
    let activeModelID: String
    @ObservedObject var catalog: ProviderCatalogStore
    let backend: BackendClient
    let canAct: () -> Bool
    @ViewBuilder let options: () -> Options
    @State private var browsed: String?
    @State private var search = ""
    @State private var downloaded: CodexModelsResponse?
    @State private var loadedID: String?
    @State private var reload = 0
    @State private var applying = false
    @State private var note: String?
    @State private var loadError: String?

    private var providers: [AgentProviderDescriptor] {
        catalog.agentProviders.filter { ($0.isExecutionEnabled && $0.supports("session.create")) || (context.session != nil && $0.matches(context.provider)) }
    }
    private var active: String {
        catalog.agentProviders.canonicalProviderId(for: context.provider) ?? context.provider ?? ""
    }
    private var target: String { browsed ?? active }
    private var current: Bool { target == active }
    private var choices: [CodexModel] {
        let list = loadedID == target ? downloaded?.models ?? [] : (current ? activeModels : [])
        return search.isEmpty ? list : list.filter {
            $0.name.localizedCaseInsensitiveContains(search) || $0.id.localizedCaseInsensitiveContains(search)
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(providers) { provider in
                        Button {
                            browsed = provider.id
                            search = ""
                            note = nil
                        } label: {
                            HStack {
                                if let image = ProviderBrandIcon.menuImage(for: provider.id, providers: providers) {
                                    Image(nsImage: image).resizable().scaledToFit().frame(width: 16, height: 16)
                                }
                                Text(provider.displayName).lineLimit(1)
                                Spacer(minLength: 0)
                            }
                            .padding(6).contentShape(Rectangle())
                            .background(target == provider.id ? Color.accentColor.opacity(0.14) : .clear,
                                        in: RoundedRectangle(cornerRadius: 5))
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(target == provider.id ? .isSelected : [])
                        .disabled(!provider.matches(context.provider) && context.session?.canSwitchProviderNow == false)
                    }
                }.padding(6)
            }.frame(width: 122)
            Divider()
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    TextField(L10n("Search models"), text: $search)
                    Button { reload += 1 } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 12))
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n("Reload models"))
                    .help(L10n("Reload models"))
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        if case .draft = context {
                            Button(L10n("默认模型")) { apply(nil) }
                                .buttonStyle(.link)
                        } else if !current {
                            Button(L10n("Use this provider")) { apply(nil) }
                                .buttonStyle(.link)
                        }
                        ForEach(choices) { model in
                            Button { apply(model) } label: {
                                HStack {
                                    Text(model.name).lineLimit(2)
                                    Spacer()
                                    if current && model.id == activeModelID { Image(systemName: "checkmark") }
                                }.padding(5).contentShape(Rectangle())
                            }.buttonStyle(.plain)
                            .disabled(context.session != nil && (current ? context.session?.canSwitchModelNow != true :
                                providers.first(where: { $0.id == target })?.supports("configuration.model.switch") != true))
                        }
                        if choices.isEmpty {
                            if loadedID != target && loadError == nil { ProgressView().controlSize(.small) }
                            else if loadError == nil { Text(L10n("No matching models")).foregroundStyle(.secondary) }
                        }
                    }
                }
                if current { options() }
                if current, let session = context.session, session.status == .running || session.status == .blocked {
                    Text(L10n("Model and reasoning changes apply next turn."))
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let message = note ?? loadError { Text(message).font(.caption).textSelection(.enabled) }
            }.padding(10).frame(width: 240)
        }
        .frame(height: 285)
        .disabled(applying || context.session?.external?.providerSwitchInFlight == true)
        .task(id: reload) {
            if catalog.agentProviders.isEmpty {
                await catalog.loadProviders()
                if catalog.agentProviders.isEmpty { note = backend.lastError }
            }
        }
        .task(id: "\(target):\(reload)") {
            let id = target
            loadError = nil
            if current && !activeModels.isEmpty && reload == 0 { return }
            if providers.first(where: { $0.id == id })?.supports("configuration.model.list") == false {
                loadedID = id
                downloaded = nil
                return
            }
            do {
                let response = try await catalog.api.models(for: id, forceRefresh: reload > 0)
                guard !Task.isCancelled else { return }
                downloaded = response
                if case .draft = context, current { catalog.acceptModels(response, for: id) }
                loadedID = id
            } catch { if !Task.isCancelled { loadError = error.localizedDescription } }
        }
    }

    private func apply(_ model: CodexModel?) {
        guard canAct(), !applying else { return }
        let provider = target
        if case .draft(_, let select) = context {
            if loadedID == provider, let downloaded { catalog.acceptModels(downloaded, for: provider) }
            select(provider, model?.id ?? "")
            return
        }
        guard let session = context.session else { return }
        let changesProvider = !current
        applying = true
        note = nil
        Task { @MainActor in
            defer { applying = false }
            if changesProvider {
                switch await backend.switchComposerProvider(session: session, to: provider) {
                case .failed: note = backend.lastError ?? L10n("Provider 切换失败"); return
                case .queued: note = L10n("Provider switch queued. Select the model after this reply."); return
                case .committed: break
                }
            }
            guard let model, changesProvider || model.id != activeModelID else { return }
            do {
                _ = try await backend.configureComposer(session: session, setting: .model(model.id))
            } catch { note = error.localizedDescription }
        }
    }
}
