import SwiftUI
import CorptieClientCore

struct ProviderSettingsHostPicker: View {
    @Environment(\.conversationStrings) private var strings
    @State private var presented = false
    let hosts: [ProviderSettingsHost]
    let host: ProviderSettingsHost?
    let select: (ProviderSettingsHost) -> Void

    var body: some View {
        ProviderSelectionDropdown(title: strings("目标设备"), value: host?.name ?? strings("选择设备"),
                                  compact: true, isPresented: $presented, showTitle: false, icon: "desktopcomputer",
                                  longList: hosts.count > 6) {
            ForEach(hosts) { item in
                ProviderMenuItem(label: item.name, selected: host?.id == item.id,
                                 detail: item.isLocal ? strings("本机") : nil) {
                    presented = false
                    select(item)
                }
            }
        }
    }
}

public struct ProviderSettingsPanel<Brand: View, Common: View>: View {
    @Environment(\.conversationStrings) private var strings
    @Bindable private var model: ProviderSettingsState
    private let active: Bool
    private let brand: (String, String) -> Brand
    private let addPath: ((ProviderEngine) -> Void)?
    private let manage: ((ProviderEngine) -> Void)?
    private let localAccountPicker: ((ProviderEngine) -> AnyView)?
    private let common: (ProviderCommonSettings) -> Common
    @State private var filterMenu = false
    @Environment(\.dynamicTypeSize) private var typeSize

    public init(model: ProviderSettingsState, active: Bool = true,
                addPath: ((ProviderEngine) -> Void)? = nil, manage: ((ProviderEngine) -> Void)? = nil,
                localAccountPicker: ((ProviderEngine) -> AnyView)? = nil,
                @ViewBuilder brand: @escaping (String, String) -> Brand,
                @ViewBuilder common: @escaping (ProviderCommonSettings) -> Common) {
        self.model = model
        self.active = active
        self.addPath = addPath
        self.manage = manage
        self.localAccountPicker = localAccountPicker
        self.brand = brand
        self.common = common
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ViewThatFits(in: .horizontal) {
                HStack {
                    segments.fixedSize()
                    Spacer(minLength: 6)
                    devices.fixedSize()
                }
                VStack(alignment: .leading, spacing: 4) {
                    HStack { Text("执行引擎", bundle: .module).font(.headline); Spacer(); devices }
                    segments
                }
            }
            if model.section == .quotas {
                HStack {
                    filter
                    Spacer()
                    if model.loading { ProgressView().controlSize(.small) }
                    Button { model.reload(refresh: true) } label: { Label(strings("刷新"), systemImage: "arrow.clockwise") }
                        .buttonStyle(.corptieAction).disabled(model.host == nil || model.loading || model.saving)
                }
            }
            if let message = model.message {
                HStack {
                    Text(message).font(.callout).foregroundStyle(.secondary)
                    if model.offline || model.needsReview || model.uncertainSave {
                        Button(strings("重新载入")) { model.show(model.needsReview || model.uncertainSave ? .engines : model.section) }
                            .buttonStyle(.corptieAction).disabled(model.loading)
                    }
                }
            }
            if model.pendingHost != nil { pendingSwitch }
            Divider()
            GeometryReader { geometry in
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 4) {
                            if model.section == .engines {
                                engines
                                if let settings = model.common {
                                    common(settings).id(ObjectIdentifier(settings))
                                        .disabled(model.loading || model.offline || model.saving)
                                        .padding(.top, 14)
                                }
                            } else if active {
                                TimelineView(.periodic(from: .now, by: 60)) { context in
                                    LazyVStack(alignment: .leading, spacing: 4) {
                                        ProviderQuotaList(model: model, brand: brand, now: context.date,
                                                          wide: geometry.size.width >= 584 && !typeSize.isAccessibilitySize)
                                    }
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.bottom, 12)
                    }
                    .onChange(of: model.catalog?.serverId) { _, _ in
                        if let focus = model.focusEngine { proxy.scrollTo(focus, anchor: .top) }
                    }
                    .onChange(of: model.focusEngine) { _, focus in
                        if let focus { proxy.scrollTo(focus, anchor: .top) }
                    }
                }
            }
            if !model.drafts.isEmpty && model.pendingHost == nil { saveBar }
        }
        .task(id: active ? model.requestID : -1) {
            if active { await model.load() }
        }
    }

    private var segments: some View {
        Picker(strings("执行引擎"), selection: Binding(get: { model.section }, set: { model.show($0) })) {
            Text("引擎配置", bundle: .module).tag(ProviderSettingsState.Section.engines)
            Text("用量与额度", bundle: .module).tag(ProviderSettingsState.Section.quotas)
        }
        .labelsHidden().pickerStyle(.segmented).fixedSize().disabled(model.saving)
    }

    private var devices: some View {
        ProviderSettingsHostPicker(hosts: model.hosts, host: model.host, select: model.select)
            .disabled(model.saving)
    }

    private var filter: some View {
        ProviderSelectionDropdown(title: strings("筛选引擎"),
            value: model.groups.first { $0.id == model.filter }?.source.name ?? "全部引擎",
            compact: true, isPresented: $filterMenu, showTitle: false, icon: "line.3.horizontal.decrease") {
                ProviderMenuItem(label: strings("全部引擎"), selected: model.filter == nil) {
                    filterMenu = false
                    model.filter = nil
                }
                ForEach(model.groups) { group in
                    ProviderMenuItem(label: group.source.name, selected: model.filter == group.id) {
                        filterMenu = false
                        model.filter = group.id
                    }
                }
            }
    }

    @ViewBuilder private var engines: some View {
        if let catalog = model.catalog {
            if catalog.engines.isEmpty { Text("这台设备还没有已接入的 Provider", bundle: .module).foregroundStyle(.secondary) }
            ForEach(catalog.engines) { engine in
                ProviderEngineRow(model: model, engine: engine, brand: brand(engine.id, engine.name),
                    addPath: model.host?.isLocal == true ? addPath.map { action in { action(engine) } } : nil,
                    manage: model.host?.isLocal == true ? manage.map { action in { action(engine) } } : nil,
                    localAccountPicker: model.host?.isLocal == true && engine.supportsAccountManagement == true
                        ? localAccountPicker : nil)
                    .id(engine.id)
                Divider()
            }
        } else if model.loading {
            HStack {
                ProgressView().controlSize(.small)
                Text(strings.format("正在读取 %@", model.host?.name ?? strings("设备"))).foregroundStyle(.secondary)
            }.padding(.vertical, 12)
        }
    }

    private var target: String { model.host?.name ?? "目标设备" }

    private var differences: String {
        (model.catalog?.engines ?? []).compactMap { engine -> String? in
            guard let value = model.drafts[engine.id] else { return nil }
            var fields: [String] = []
            if engine.programId != value.programId {
                let version = engine.programs.first { $0.id == value.programId }?.title
                fields.append("执行程序 " + (version ?? "请重新选择"))
            }
            if engine.accountId != value.accountId {
                let before = engine.accounts.first { $0.current }?.name ?? "未选择"
                let after = engine.accounts.first { $0.id == value.accountId }?.name ?? "请重新选择"
                fields.append("账号 " + before + " → " + after)
            }
            if engine.sourceId != value.sourceId { fields.append("模型来源") }
            if engine.enabled != value.enabled { fields.append(value.enabled == true ? "启用" : "停用") }
            return engine.name + " " + fields.joined(separator: "、")
        }.joined(separator: " · ")
    }

    private var pendingSwitch: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(strings.format("%@ 有未保存的更改", target)).font(.callout.weight(.medium))
            if !model.drafts.isEmpty { Text(differences).font(.caption).foregroundStyle(.secondary) }
            if model.common?.dirty == true {
                Text("共用配置有未保存的更改，请继续编辑并分别保存，或放弃更改。", bundle: .module)
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                Button(strings.format("保存到 %@ 并切换", target)) { Task { await model.save() } }
                    .buttonStyle(.corptiePrimary).disabled(cannotSave)
            }
            HStack {
                Button(strings("放弃更改并切换")) { model.discard() }.buttonStyle(.corptieAction)
                Button(strings("继续编辑")) { model.cancelSwitch() }.buttonStyle(.corptieInline)
            }.disabled(model.saving)
        }
    }

    private var cannotSave: Bool { model.loading || model.offline || model.needsReview || model.uncertainSave || model.saving }

    private var saveBar: some View {
        VStack(alignment: .leading, spacing: 6) {
            Divider()
            Text(differences).font(.caption).foregroundStyle(.secondary)
            HStack {
                Spacer()
                Button(strings("放弃更改")) { model.discard() }.buttonStyle(.corptieAction).disabled(model.saving)
                Button(model.saving ? strings("正在保存…") : strings.format("保存到 %@", target)) { Task { await model.save() } }
                    .buttonStyle(.corptiePrimary).disabled(cannotSave)
            }
        }
    }
}

/// Keep the editor mounted across width changes, including its task and any unsaved input.
public struct ProviderSettingsRow<Content: View>: View {
    private let title: String
    private let content: Content
    @State private var inline = false
    @ScaledMetric(relativeTo: .body) private var titleWidth: CGFloat = 125

    public init(_ title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    public var body: some View {
        let layout = inline
            ? AnyLayout(HStackLayout(alignment: .top, spacing: 10))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
        let threshold = titleWidth + 410
        layout {
            Text(title).font(.callout.weight(.semibold))
                .frame(width: inline ? titleWidth : nil, alignment: .leading)
                .frame(minHeight: inline ? 28 : nil, alignment: .leading)
                .accessibilityAddTraits(.isHeader)
            content.frame(maxWidth: .infinity, alignment: .leading)
        }
        .labeledContentStyle(ProviderFieldStyle())
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: Bool.self) { $0.size.width >= threshold } action: { inline = $0 }
    }
}

private struct ProviderFieldStyle: LabeledContentStyle {
    @ScaledMetric(relativeTo: .body) private var labelWidth: CGFloat = 84

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 10) {
            configuration.label.font(.callout).foregroundStyle(.secondary)
                .frame(width: labelWidth, alignment: .leading)
            configuration.content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
