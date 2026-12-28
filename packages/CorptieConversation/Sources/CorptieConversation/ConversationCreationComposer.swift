import SwiftUI
import CorptieClientCore

private let creationTouchTarget: CGFloat = 44
#if os(iOS)
private let creationControlHeight = creationTouchTarget
#else
private let creationControlHeight: CGFloat = 28
#endif

/// Both app bundles ship the same provider icons under platform-specific names.
public struct ConversationProviderIcon {
    public let desktopAsset: String
    public let mobileAsset: String

    public init?(provider: String?) {
        switch provider?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "codex-app-server", "codex": (desktopAsset, mobileAsset) = ("codex", "ProviderCodex")
        case "claude-sdk", "claude", "claude-code", "claude_code", "claude code":
            (desktopAsset, mobileAsset) = ("claude-code", "ProviderClaudeCode")
        case "openclacky", "clacky", "open-clacky": (desktopAsset, mobileAsset) = ("openclacky", "ProviderOpenClacky")
        #if os(iOS)
        case "antigravity", "google antigravity": (desktopAsset, mobileAsset) = ("antigravity", "ProviderAntigravity")
        #endif
        default: return nil
        }
    }
}

extension ComposerPermissionChoice {
    var titleKey: String {
        switch sandbox {
        case "read-only": "只读"
        case "workspace-write": "工作区可写"
        case "danger-full-access": "完全访问"
        default: "权限"
        }
    }

    // Device settings may combine a sandbox and approval policy outside the presets.
    func displayName(_ strings: ConversationStrings) -> String {
        let name = strings(titleKey)
        guard !Self.choices.contains(self) else { return name }
        let policy = switch approval {
        case "on-request": strings("请求时询问")
        case "ask-risky": strings("风险操作时询问")
        case "on-failure": strings("失败时询问")
        case "never": strings("从不询问")
        default: approval
        }
        return name + " · " + policy
    }
}

struct ComposerPermissionOptions: View {
    @Environment(\.conversationStrings) private var strings
    let selection: ComposerPermissionChoice?
    var unavailableReason: String?
    var note: String?
    let select: (ComposerPermissionChoice) -> Void

    var body: some View {
        if let selection, !ComposerPermissionChoice.choices.contains(selection) {
            Text(selection.displayName(strings))
        }
        if let message = unavailableReason ?? note { Text(verbatim: message) }
        ForEach(ComposerPermissionChoice.choices, id: \.sandbox) { choice in
            Button { select(choice) } label: {
                HStack {
                    Text(strings(choice.titleKey))
                    if choice == selection { Image(systemName: "checkmark") }
                }
            }.disabled(unavailableReason != nil)
        }
    }
}

public struct ComposerPermissionMenu: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.compactCreationControls) private var compactCreation
    @Environment(\.conversationStrings) private var strings
    private let selection: ComposerPermissionChoice?
    private let disabled: Bool
    private let compact: Bool
    private let unavailableReason: String?
    private let note: String?
    private let select: (ComposerPermissionChoice) -> Void

    public init(selection: ComposerPermissionChoice?, disabled: Bool, compact: Bool = false,
                unavailableReason: String? = nil, note: String? = nil, select: @escaping (ComposerPermissionChoice) -> Void) {
        self.selection = selection
        self.disabled = disabled
        self.compact = compact
        self.unavailableReason = unavailableReason
        self.note = note
        self.select = select
    }

    private var minimumHitSize: CGFloat? {
        #if os(iOS)
        creationTouchTarget
        #else
        compactCreation ? creationTouchTarget : nil
        #endif
    }

    public var body: some View {
        let label = Text(strings(selection?.titleKey ?? "权限"))
        let value = selection.map { Text($0.displayName(strings)) } ?? label
        let description = (unavailableReason ?? note).map { Text(verbatim: $0) } ?? value
        Menu {
            ComposerPermissionOptions(selection: selection, unavailableReason: unavailableReason, note: note, select: select)
        } label: {
            HStack(spacing: 4) {
                Image(systemName: unavailableReason == nil ? "shield" : "lock.shield")
                if !compact && !compactCreation { label.lineLimit(1).transition(.opacity) }
            }
            .font(.system(size: compactCreation ? 14 : 12))
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: compact)
            .frame(minWidth: minimumHitSize, minHeight: minimumHitSize)
            .contentShape(Rectangle())
        }
        .corptieIconMenuStyle().menuIndicator(.hidden)
        .fixedSize().disabled(disabled)
        .help(description)
        .accessibilityLabel(Text("权限", bundle: .module))
        .accessibilityValue(value)
        .accessibilityHint((unavailableReason ?? note).map { Text(verbatim: $0) } ?? Text(""))
    }
}

public struct ConversationModelButton<Picker: View>: View {
    let logo: Image?
    let model: String
    let reasoning: String
    let serviceTier: String?
    let busy: Bool
    let maxWidth: CGFloat
    let compact: Bool
    let reasoningLabels: [String]
    let step: ((Int) -> Void)?
    @State private var hovered = false
    @ViewBuilder let picker: () -> Picker
    @State private var showsPicker = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.compactCreationControls) private var compactCreation

    public init(logo: Image?, model: String, reasoning: String, serviceTier: String?, busy: Bool = false,
                maxWidth: CGFloat, compact: Bool = false, reasoningLabels: [String] = [],
                step: ((Int) -> Void)? = nil, @ViewBuilder picker: @escaping () -> Picker) {
        self.logo = logo
        self.model = model
        self.reasoning = reasoning
        self.serviceTier = serviceTier
        self.busy = busy
        self.maxWidth = maxWidth
        self.compact = compact
        self.reasoningLabels = reasoningLabels
        self.step = step
        self.picker = picker
    }

    public var body: some View {
        trigger(highlighted: showsPicker)
            .onHover { hovered = $0 }
            .composerReasoningWheel(enabled: hovered && !showsPicker && step != nil) { step?($0) }
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.18), value: compact)
            .conversationCard(isPresented: $showsPicker, above: true, mobileAlignment: .bottom,
                              surface: .modelPicker, toggle: .rectangle, content: picker)
    }

    public func trigger(highlighted: Bool) -> some View {
        let logoSize: CGFloat = compact || compactCreation ? 14 : 18
        #if os(macOS)
        let progressInLogo = busy && !compact && !compactCreation
        let buttonWidth = compact ? ComposerShellMetrics.actionGlyphEdge : maxWidth
        #else
        let progressInLogo = false
        let minimumWidth = compact ? ComposerShellMetrics.actionGlyphEdge : nil
        #endif
        return Button { showsPicker.toggle() } label: {
            HStack(spacing: 3) {
                if ComposerServiceTier.isFast(serviceTier) {
                    Image(systemName: "bolt.fill")
                        .imageScale(compactCreation ? .small : .medium)
                        .foregroundStyle(ComposerPalette.modelAccent)
                        .accessibilityLabel(Text("Fast", bundle: .module))
                }
                if compact && hovered && step != nil && !reasoning.isEmpty {
                    ComposerReasoningIndicator(value: reasoning, labels: reasoningLabels, height: 14, fontSize: 10)
                        .font(.system(size: 10, weight: .medium, design: .rounded))
                        .accessibilityHidden(true)
                } else if progressInLogo {
                    ComposerModelMenuLabel.activity.frame(width: logoSize, height: logoSize)
                } else {
                    Group {
                        if let logo { logo.resizable().interpolation(.high).scaledToFit() }
                        else { Image(systemName: "cpu") }
                    }
                    .frame(width: logoSize, height: logoSize)
                    .accessibilityHidden(true)
                }
                if !compact {
                    ComposerModelMenuLabel(modelLabel: model, reasoningShortLabel: reasoning, isBusy: busy && !progressInLogo,
                        maxWidth: maxWidth, showsSurface: false, presentation: compactCreation ? .compact : .regular,
                        reasoningLabels: reasoningLabels)
                        .transition(.opacity)
                }
            }
            .padding(.horizontal, compact || compactCreation ? 0 : 3)
            #if os(macOS)
            // The toolbar and card anchor share one stable width. Leave any
            // spare space after the group, never between the name and level.
            .frame(minWidth: compactCreation ? 84 : buttonWidth, maxWidth: buttonWidth,
                   alignment: compact || compactCreation ? .center : .leading)
            #else
            .frame(minWidth: compactCreation ? 84 : minimumWidth, maxWidth: maxWidth)
            .fixedSize(horizontal: !compactCreation, vertical: false)
            #endif
            .frame(height: max(ComposerShellMetrics.modelMenuHeight, creationControlHeight))
            .contentShape(Rectangle())
        }
        .buttonStyle(CorptieInlineButtonStyle(selected: highlighted))
    }
}

/// Native text input and attachment decoding stay with the platform. The
/// editor keeps the same identity and height as controls wrap or images arrive.
public struct ConversationCreationEditor<Editor: View, Attachments: View>: View {
    let editor: Editor
    let attachments: Attachments

    public init(@ViewBuilder editor: () -> Editor, @ViewBuilder attachments: () -> Attachments) {
        self.editor = editor()
        self.attachments = attachments()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            editor.frame(maxHeight: .infinity)
            attachments
        }
        .frame(height: ComposerShellMetrics.maximumInputHeight)
        .padding(.horizontal, 10)
    }
}

public struct ConversationCreationComposer<Content: View, Usage: View>: View {
    let providers: [ClientCatalogProvider]
    let selection: SessionModelSelection
    let catalog: ClientProviderModels?
    let permission: ComposerPermissionChoice?
    let selectPermission: (ComposerPermissionChoice) -> Void
    let load: @MainActor (String, Bool) async throws -> ClientProviderModels
    let select: (SessionModelSelection, ClientProviderModels?) -> Void
    let logo: (String) -> Image?
    let attachments: ComposerAttachmentMenuItems
    let canSend: Bool
    let busy: Bool
    let submit: () -> Void
    let content: Content
    let usage: Usage
    let destinationID: Int
    let locked: Bool
    @Environment(\.conversationStrings) private var strings
    @Environment(\.compactCreationControls) private var compact

    public init(destinationID: Int, locked: Bool = false, providers: [ClientCatalogProvider], selection: SessionModelSelection, catalog: ClientProviderModels?,
                permission: ComposerPermissionChoice?, selectPermission: @escaping (ComposerPermissionChoice) -> Void,
                load: @escaping @MainActor (String, Bool) async throws -> ClientProviderModels,
                select: @escaping (SessionModelSelection, ClientProviderModels?) -> Void,
                logo: @escaping (String) -> Image? = { _ in nil },
                attachments: ComposerAttachmentMenuItems, canSend: Bool, busy: Bool, submit: @escaping () -> Void,
                @ViewBuilder content: () -> Content, @ViewBuilder usage: () -> Usage) {
        self.destinationID = destinationID
        self.locked = locked
        self.providers = providers
        self.selection = selection
        self.catalog = catalog
        self.permission = permission
        self.selectPermission = selectPermission
        self.load = load
        self.select = select
        self.logo = logo
        self.attachments = attachments
        self.canSend = canSend
        self.busy = busy
        self.submit = submit
        self.content = content()
        self.usage = usage()
    }

    private var provider: ClientCatalogProvider? { providers.first { $0.id == selection.providerId } }

    private var addIcon: some View {
        Image(systemName: "plus").font(.system(size: compact ? 14 : 16))
            .frame(width: creationControlHeight, height: creationControlHeight)
            .contentShape(Rectangle())
    }

    private var attachmentButton: some View {
        Menu { attachments } label: { addIcon }
            .corptieIconMenuStyle()
            .menuIndicator(.hidden)
            .fixedSize()
            .disabled(attachments.importing)
            .accessibilityLabel(Text("添加图片", bundle: .module))
            .help(Text("添加图片", bundle: .module))
            .accessibilityIdentifier("creation-composer.more-actions")
    }

    private func permissionButton(compact: Bool = false) -> some View {
        let editable = provider?.supports("configuration.permissions.update") == true
        return ComposerPermissionMenu(selection: editable ? permission : nil, disabled: provider == nil, compact: compact,
            unavailableReason: editable ? nil : strings("当前设备或执行引擎不支持更改权限。"),
            select: selectPermission)
            .accessibilityIdentifier("creation-permission-menu")
    }

    private var sendButton: some View {
        ComposerSendControl(disabled: !canSend, busy: busy, action: submit)
            .keyboardShortcut(.return, modifiers: .command)
    }

    public var body: some View {
        SessionComposerLayout {
            content
        } toolbar: {
            toolbar
                .disabled(locked)
                .id(destinationID)
                .accessibilityIdentifier("creation-composer-toolbar")
        }
    }

    @ViewBuilder private var toolbar: some View {
        #if os(macOS)
        if locked {
            // The submitted draft is already in the transcript. Keep its toolbar
            // on the same single row as the session that will replace it.
            SessionComposerToolbar {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 4) { permissionButton(); modelButton() }
                    HStack(spacing: 4) { permissionButton(compact: true); modelButton(iconOnly: true) }
                }
            } usage: {
                attachmentButton
                usage
            } voice: {
                EmptyView()
            } action: {
                sendButton
            }
        } else { draftToolbar }
        #else
        draftToolbar
        #endif
    }

    private var draftToolbar: some View {
        ComposerEditorRowLayout(minimumEditorWidth: 0, preservesLeadingContentWidth: true, compact: compact) {
            HStack(spacing: compact ? 2 : 8) {
                attachmentButton
                usage.fixedSize(horizontal: compact, vertical: false)
                    #if os(macOS)
                    // A pending quota must not change the toolbar's wrapping threshold.
                    .frame(minWidth: compact ? nil : 64, minHeight: compact ? nil : ComposerShellMetrics.usageSlotHeight,
                           alignment: .leading)
                    #endif
                Spacer(minLength: 0)
                permissionButton()
            }
            HStack(spacing: compact ? 2 : 8) {
                modelButton()
                sendButton
            }
        }
    }

    var reasoningControl: (level: String?, labels: [String], step: ((Int) -> Void)?) {
        let id = selection.effectiveModel(in: catalog)
        let active = catalog?.models.first { $0.id == id }
        let levels = provider?.isExecutionEnabled == true && provider?.supports("configuration.reasoning.switch") == true
            ? active?.reasoningLevels ?? [] : []
        let preset = (id == catalog?.currentModel ? catalog?.currentReasoningLevel : nil) ?? active?.defaultReasoningLevel
        let steps = ReasoningSliderSteps(levels: levels, current: selection.reasoningLevel, defaultLevel: preset)
        let level = steps.current ?? selection.reasoningLevel
        let step: ((Int) -> Void)? = locked || busy || levels.count < 2 ? nil : { direction in
            guard let next = steps.stepped(by: direction) else { return }
            var updated = selection
            updated.reasoningLevel = next
            select(updated, catalog)
        }
        return (level, levels.map(ComposerModelLabel.reasoningShort), step)
    }

    private func modelButton(iconOnly: Bool = false) -> some View {
        let model = selection.modelName(in: catalog) ?? strings("默认模型")
        let title = strings("选择执行引擎和模型")
        let (level, labels, step) = reasoningControl
        let reasoning = level.map(ComposerModelLabel.reasoningShort) ?? ""
        return ConversationModelButton(logo: logo(provider?.id ?? ""), model: model, reasoning: reasoning,
                                serviceTier: selection.serviceTier, maxWidth: compact ? 136 : 194, compact: iconOnly,
                                reasoningLabels: labels, step: step) {
            DraftModelPicker(providers: providers, selection: selection, active: catalog, logo: logo,
                             load: load, select: select)
        }
        .disabled(providers.isEmpty)
        .help(title)
        .accessibilityLabel([title, provider?.displayName, model, level.map { strings(ComposerModelLabel.reasoningTitle($0)) }].compactMap { $0 }.joined(separator: " · "))
        .accessibilityIdentifier("creation-provider-model-menu")
        .accessibilityValue(ComposerServiceTier.isFast(selection.serviceTier) ? strings("Fast") : "")
    }
}

/// Browsing another provider never changes the draft until a row is chosen.
/// Settings can reset the provider, a new conversation always keeps one selected.
struct DraftModelPicker: View {
    @Environment(\.conversationStrings) private var strings
    let providers: [ClientCatalogProvider]
    let selection: SessionModelSelection
    let active: ClientProviderModels?
    let logo: (String) -> Image?
    let load: @MainActor (String, Bool) async throws -> ClientProviderModels
    let select: (SessionModelSelection, ClientProviderModels?) -> Void
    var resetTitle: String?
    var fallbackProvider: String?
    @State private var search = ""
    #if os(iOS)
    var body: some View {
        MobileConversationModelPicker(search: $search, providers: providers, selection: selection,
            catalog: active, resetTitle: resetTitle, fallbackProvider: fallbackProvider,
            load: { id, refresh in (try await load(id, refresh), nil) },
            confirm: { value, catalog in select(value, catalog) })
    }
    #else
    @State private var browsed: String?
    @State private var revision = 0
    @State private var selectionRevision = 0
    @State private var downloaded: (id: String, catalog: ClientProviderModels)?
    @State private var failure: String?

    private var target: String { browsed ?? selection.providerId ?? fallbackProvider ?? "" }
    private var provider: ClientCatalogProvider? { providers.first { $0.id == target } }
    private var current: Bool { target == selection.providerId }
    private var catalog: ClientProviderModels? {
        if downloaded?.id == target { return downloaded?.catalog }
        return current ? active : nil
    }

    var body: some View {
        ConversationModelPicker(search: $search,
            searchTitle: strings("搜索模型"),
            refreshTitle: strings("刷新模型"),
            modelListID: target, refresh: { revision += 1 }) {
            if let resetTitle {
                Button(resetTitle) { select(.init(), nil); browsed = nil; search = "" }
                    .buttonStyle(.corptieLink).font(.caption).padding(6)
            }
            ForEach(providers) { item in
                Button { browsed = item.id; search = "" } label: {
                    HStack {
                        if let image = logo(item.id) {
                            image.resizable().scaledToFit().frame(width: 16, height: 16)
                        }
                        Text(item.displayName).lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .padding(6).contentShape(Rectangle())
                }
                .buttonStyle(.corptieRow(selected: target == item.id))
                .accessibilityAddTraits(target == item.id ? .isSelected : [])
                .disabled(!item.isExecutionEnabled)
            }
        } models: {
            if provider?.isExecutionEnabled == true {
                let matches = (catalog?.models ?? []).filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search)
                    || $0.id.localizedCaseInsensitiveContains(search) }
                Button { choose(nil) } label: { Text("默认模型", bundle: .module) }.buttonStyle(.corptieLink)
                ForEach(matches) { model in
                    ConversationModelRow(model.name, selected: current && selection.model == model.id) { choose(model.id) }
                }
                if provider?.supports("configuration.model.list") != true {
                    Text("此执行引擎仅支持默认模型。", bundle: .module).font(.caption)
                } else if let failure {
                    Text(failure).font(.caption).foregroundStyle(.secondary).lineLimit(3)
                } else if catalog == nil {
                    ProgressView().controlSize(.small)
                } else if matches.isEmpty {
                    Text("没有匹配的模型", bundle: .module).foregroundStyle(.secondary)
                }
            } else { Text("此执行引擎暂不可用。", bundle: .module).font(.caption) }
        } options: {
            if current, let provider, let catalog, let id = selection.effectiveModel(in: catalog),
               let model = catalog.models.first(where: { $0.id == id }), resetTitle == nil || selection.model != nil {
                options(provider, model: model, catalog: catalog)
            }
        }
        .frame(idealWidth: 363, maxWidth: 363, idealHeight: 285, maxHeight: 285)
        .task(id: [target, String(revision)]) {
            let id = target, previousSelection = selectionRevision
            failure = nil
            downloaded = nil
            guard provider?.isExecutionEnabled == true, provider?.supports("configuration.model.list") == true,
                  !current || active?.models.isEmpty != false || revision > 0 else { return }
            do {
                let result = try await load(id, revision > 0)
                guard !Task.isCancelled, id == target else { return }
                downloaded = (id, result)
                // A delayed refresh must not undo a choice made while it was in flight.
                if current, resetTitle == nil, selectionRevision == previousSelection { select(selection, result) }
            } catch {
                if !Task.isCancelled { failure = strings("模型列表暂不可用，请刷新重试。") }
            }
        }
    }

    private func choose(_ id: String?) {
        guard provider?.isExecutionEnabled == true else { return }
        commit(selection.choosing(provider: target, model: id), catalog)
    }

    private func commit(_ value: SessionModelSelection, _ catalog: ClientProviderModels?) {
        selectionRevision += 1
        select(value, catalog)
    }

    @ViewBuilder private func options(_ provider: ClientCatalogProvider, model: ClientCatalogModel,
                                      catalog: ClientProviderModels) -> some View {
        HStack(alignment: .bottom, spacing: 8) {
            if provider.supports("configuration.serviceTier.switch"),
               let mode = ComposerServiceTier(tiers: model.serviceTiers, current: selection.serviceTier, available: true) {
                ConversationFastModeToggle(mode: mode,
                    hint: strings("可能消耗更多额度或产生更高费用。")) { value in
                    var updated = selection
                    updated.serviceTier = value
                    commit(updated, catalog)
                }
            }
            if provider.supports("configuration.reasoning.switch"), let levels = model.reasoningLevels, !levels.isEmpty {
                let preset = (model.id == catalog.currentModel ? catalog.currentReasoningLevel : nil) ?? model.defaultReasoningLevel
                ConversationReasoningSlider(strings("推理强度"),
                    levels: levels, current: selection.reasoningLevel, defaultLevel: preset,
                    label: { level in
                        let title = strings(ComposerModelLabel.reasoningTitle(level))
                        return level == preset ? strings("默认") + " · " + title : title
                    }, select: { level in
                        var updated = selection
                        updated.reasoningLevel = level == preset && resetTitle != nil ? nil : level
                        commit(updated, catalog)
                    })
                    .id([provider.id, model.id])
            }
        }
    }
    #endif
}

private extension View {
    func creationPickerLabel(compact: Bool, iconOnly: Bool = false) -> some View {
        let height = compact ? creationTouchTarget : creationControlHeight
        return padding(.horizontal, iconOnly ? 5 : (compact ? 6 : 9))
            .frame(minWidth: height, minHeight: height)
            .contentShape(Rectangle())
    }
}

public struct CreationProjectButton: View {
    let title: ClientProjectTitle
    @Binding var presented: Bool
    @Environment(\.compactCreationControls) private var compact

    public init(_ title: ClientProjectTitle, presented: Binding<Bool>) {
        self.title = title
        _presented = presented
    }

    public var body: some View {
        HStack(spacing: 0) {
            Button { presented.toggle() } label: {
                Label {
                    ProjectTitleLabel(title)
                } icon: {
                    Image(systemName: "folder")
                }
                .lineLimit(1).truncationMode(.middle)
                .creationPickerLabel(compact: compact)
            }
            .buttonStyle(ProjectPickerButtonStyle())
            .accessibilityLabel(title.plainText)
            .help(title.plainText)
            .accessibilityIdentifier("creation-project-button")
        }
    }
}

public struct CreationHostOption: Identifiable {
    public let id: String
    public let device: ProjectTitleDevice
    public let issue: String?
    public let showSingleBadge: Bool

    public init(id: String, device: ProjectTitleDevice, issue: String? = nil, showSingleBadge: Bool = true) {
        self.id = id
        self.device = device
        self.showSingleBadge = showSingleBadge
        self.issue = issue
    }
}

public struct CreationBotOption: Identifiable {
    public let host: CreationHostOption
    public let roleID: String
    public let name: String
    public let avatar: String?
    public let issue: String?
    public var id: String { "\(host.id.utf8.count):\(host.id)\(roleID)" }

    public init(host: CreationHostOption, roleID: String, name: String, avatar: String? = nil,
                issue: String? = nil) {
        self.host = host
        self.roleID = roleID
        self.name = name
        self.avatar = avatar
        self.issue = issue ?? host.issue
    }
}

private struct CreationDeviceIcon: View {
    let device: ProjectTitleDevice?

    var body: some View {
        let image = device.map { DeviceBadge.image(for: $0.icon) } ?? Image(systemName: "desktopcomputer")
        image.resizable().scaledToFit().frame(width: 20, height: 20)
    }
}

/// Unavailable entries explain the issue without exposing a selectable action in the card.
private struct CreationChoiceRow<Label: View>: View {
    let issue: String?
    let action: () -> Void
    @ViewBuilder let label: () -> Label

    var body: some View {
        if issue == nil {
            Button(action: action, label: label)
                .buttonStyle(ProjectPickerButtonStyle())
        } else {
            label()
                .opacity(0.45)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isStaticText)
        }
    }
}

private struct CreationHostButton: View {
    let hosts: [CreationHostOption]
    let current: CreationHostOption?
    let choose: (String) -> Void
    @Environment(\.compactCreationControls) private var compact
    @State private var presented = false

    var body: some View {
        Button { presented = true } label: {
            CreationDeviceIcon(device: current?.device)
                .creationPickerLabel(compact: compact, iconOnly: true)
        }
        .buttonStyle(ProjectPickerButtonStyle())
        .accessibilityLabel("选择设备")
        .accessibilityValue(current?.device.name ?? "")
        .accessibilityIdentifier("creation-host-button")
        .help("选择设备")
        .conversationCard(isPresented: $presented, above: true, alignLeading: true) {
            ScrollView {
                LazyVStack(spacing: 2) {
                    ForEach(hosts) { host in
                        CreationChoiceRow(issue: host.issue) {
                            presented = false
                            if current?.id != host.id { choose(host.id) }
                        } label: {
                            HStack(spacing: 9) {
                                CreationDeviceIcon(device: host.device).accessibilityHidden(true)
                                VStack(alignment: .leading) {
                                    Text(host.device.name).lineLimit(1).truncationMode(.middle)
                                        .help(host.device.name)
                                    if let issue = host.issue { Text(issue).font(.caption).foregroundStyle(.secondary) }
                                }
                                Spacer(minLength: 3)
                                if current?.id == host.id { Image(systemName: "checkmark").accessibilityHidden(true) }
                            }.padding(.horizontal, 10).frame(minHeight: 44).contentShape(Rectangle())
                        }
                        .accessibilityLabel(host.device.name)
                        .accessibilityValue(host.issue ?? "")
                        .accessibilityAddTraits(current?.id == host.id ? .isSelected : [])
                    }
                }
            }
            .frame(width: 248, height: min(320, CGFloat(hosts.count) * 46))
            .padding(8)
        }
    }
}

public struct ConversationCreationDestination<Role, Avatar: View, Project: View>: View {
    let roles: [Role]
    let id: KeyPath<Role, String>
    let name: KeyPath<Role, String>
    let selected: String?
    let hosts: [CreationHostOption]
    let hostID: String?
    let selectHost: ((String) -> Void)?
    let hostForRole: (Role) -> CreationHostOption?
    let roleIssue: (Role) -> String?
    let select: (Role) -> Void
    let avatar: (Role, CGFloat) -> Avatar
    let project: Project
    @State private var choosingRole = false
    @State private var query = ""
    @Environment(\.compactCreationControls) private var compact

    public init(roles: [Role], id: KeyPath<Role, String>, name: KeyPath<Role, String>, selected: String?,
                hosts: [CreationHostOption] = [], hostID: String? = nil,
                selectHost: ((String) -> Void)? = nil,
                hostForRole: @escaping (Role) -> CreationHostOption? = { _ in nil },
                roleIssue: @escaping (Role) -> String? = { _ in nil },
                select: @escaping (Role) -> Void, @ViewBuilder avatar: @escaping (Role, CGFloat) -> Avatar,
                @ViewBuilder project: () -> Project) {
        self.roles = roles
        self.id = id
        self.name = name
        self.selected = selected
        self.hosts = hosts
        self.hostID = hostID
        self.selectHost = selectHost
        self.hostForRole = hostForRole
        self.roleIssue = roleIssue
        self.select = select
        self.avatar = avatar
        self.project = project()
    }

    public var body: some View {
        let role = roles.first(where: { $0[keyPath: id] == selected })
        HStack(spacing: compact ? 6 : 7) {
            if let selectHost, hosts.count > 1 || (hostID != nil && hosts.first?.id != hostID) {
                CreationHostButton(hosts: hosts, current: hosts.first { $0.id == hostID }, choose: selectHost)
                    .layoutPriority(1)
            } else if let host = hosts.first(where: { $0.id == hostID }), host.showSingleBadge {
                #if os(iOS)
                ProjectTitleDeviceBadge(host.device)
                #else
                CreationDeviceIcon(device: host.device).accessibilityLabel(host.device.name)
                #endif
            }
            project
            Button { query = ""; choosingRole = true } label: {
                HStack(spacing: compact ? 4 : 6) {
                    if let role {
                        avatar(role, compact ? 16 : 20)
                        Text(role[keyPath: name]).lineLimit(1).truncationMode(.tail)
                    } else {
                        Image(systemName: "person.crop.circle")
                        Text("BOT", bundle: .module).lineLimit(1)
                    }
                }
                .creationPickerLabel(compact: compact)
            }
            .buttonStyle(ProjectPickerButtonStyle())
            .accessibilityLabel(Text("BOT", bundle: .module))
            .accessibilityValue(role?[keyPath: name] ?? "")
            .disabled(roles.isEmpty)
            .conversationCard(isPresented: $choosingRole) {
                let matches = query.isEmpty ? roles : roles.filter {
                    $0[keyPath: name].localizedStandardContains(query)
                        || hostForRole($0)?.device.name.localizedStandardContains(query) == true
                }
                VStack(spacing: 4) {
                    if hosts.count > 1 || roles.count > 6 {
                        TextField("搜索 BOT 或设备", text: $query).textFieldStyle(.plain).padding(8)
                    }
                    if matches.isEmpty { Text("没有匹配的 BOT").foregroundStyle(.secondary) }
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            ForEach(matches, id: id) { role in
                                let issue = roleIssue(role)
                                CreationChoiceRow(issue: issue) {
                                    select(role)
                                    choosingRole = false
                                } label: {
                                    HStack(spacing: 8) {
                                        avatar(role, 24)
                                        VStack(alignment: .leading) {
                                            Text(role[keyPath: name]).lineLimit(1)
                                            if let issue { Text(issue).font(.caption).foregroundStyle(.secondary) }
                                        }
                                        Spacer(minLength: 4)
                                        if role[keyPath: id] == selected { Image(systemName: "checkmark") }
                                        if hosts.count > 1, let device = hostForRole(role)?.device {
                                            Text(device.name).lineLimit(1).font(.caption).foregroundStyle(.secondary)
                                            DeviceBadge(id: device.id, icon: device.icon, side: 18)
                                        }
                                    }
                                    .padding(.horizontal, 8).frame(minHeight: 44).contentShape(Rectangle())
                                }
                            }
                        }
                    }
                    .frame(height: min(320, CGFloat(matches.count) * 46))
                }
                .frame(width: hosts.count > 1 ? 280 : 240)
                .padding(8)
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: hosts.count > 1 ? 600 : 412, minHeight: 34, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .font(.system(size: compact ? 11 : 12)).foregroundStyle(.secondary)
        .accessibilityIdentifier("creation-destination")
    }
}
