import SwiftUI
import CorptieClientCore

public extension EnvironmentValues {
    /// The settings window selects one layout for the toolbar, content and sheets.
    @Entry var phoneProviderSettings = false
}

struct ProviderSettingsHostPicker: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.phoneProviderSettings) private var phone
    @State private var presented = false
    let hosts: [ProviderSettingsHost]
    let host: ProviderSettingsHost?
    let select: (ProviderSettingsHost) -> Void

    var body: some View {
        ProviderSelectionDropdown(title: strings("目标设备"), value: host?.name ?? strings("选择设备"),
                                  compact: true, isPresented: $presented, showTitle: false, icon: "desktopcomputer",
                                  longList: hosts.count > 6, capsule: phone) {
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

/// Use the same segment layout and focus handling as the creation and settings panels.
public struct CorptieSegmentedControl<Choice: Hashable>: View {
    private let title: String
    private let options: [Choice]
    @Binding private var selection: Choice
    private let label: (Choice) -> String

    public init(_ title: String, options: [Choice], selection: Binding<Choice>, label: @escaping (Choice) -> String) {
        self.title = title
        self.options = options
        _selection = selection
        self.label = label
    }

    public var body: some View {
        ProviderSegments(title: title, expanded: true) {
            ForEach(options, id: \.self) { option in
                ProviderSegment(title: label(option), selected: selection == option, expanded: true) {
                    selection = option
                }
            }
        }
    }
}

struct ProviderSegments<Content: View>: View {
    @Environment(\.colorScheme) private var scheme
    let title: String
    var expanded = false
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 2) { content }
            .padding(.horizontal, 3)
            .padding(.vertical, expanded ? 0 : 3)
            .background {
                RoundedRectangle(cornerRadius: expanded ? 22 : 8)
                    .fill(Color.primary.opacity(scheme == .dark ? 0.08 : 0.065))
                    .padding(.vertical, expanded ? 2 : 0)
            }
            .accessibilityElement(children: .contain).accessibilityLabel(title)
    }
}

struct ProviderSegment: View {
    @Environment(\.colorScheme) private var scheme
    let title: String
    var icon: String? = nil
    let selected: Bool
    var expanded = false
    let choose: () -> Void

    var body: some View {
        Button(action: choose) {
            Group {
                if let icon { Image(systemName: icon) }
                else { Text(title).lineLimit(expanded ? 2 : 1).minimumScaleFactor(0.8) }
            }
            .font((expanded ? Font.subheadline : .callout).weight(selected ? .semibold : .medium))
            .foregroundStyle(selected || expanded ? Color.primary : Color.secondary)
            .padding(.horizontal, expanded ? 5 : (icon == nil ? 13 : 11))
            .frame(maxWidth: expanded ? .infinity : nil)
            #if os(iOS)
            .frame(minWidth: 44, minHeight: expanded ? 34 : 38)
            #else
            .frame(minHeight: 27)
            #endif
            .background(selected ? Color(white: scheme == .dark ? 0.28 : 1) : .clear,
                        in: RoundedRectangle(cornerRadius: expanded ? 19 : 6))
            .padding(.vertical, expanded ? 5 : 0)
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .accessibilityLabel(title).help(title)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

public struct ProviderSettingsPanel<Brand: View, Common: View>: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.phoneProviderSettings) private var phone
    @Bindable private var model: ProviderSettingsState
    private let active: Bool
    private let showsUsage: Bool
    private let connectionID: UUID?
    @State private var period = TokenUsagePeriod.today
    @State private var revision = 0
    @State private var usage: TokenUsageResult?
    private let brand: (String, String) -> Brand
    private let addPath: ((ProviderEngine) -> Void)?
    private let manage: ((ProviderEngine) -> Void)?
    private let localAccountPicker: ((ProviderEngine) -> AnyView)?
    private let common: (ProviderCommonSettings) -> Common
    @State private var filterMenu = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.locale) private var locale

    public init(model: ProviderSettingsState, active: Bool, showsUsage: Bool, connectionID: UUID? = nil,
                addPath: ((ProviderEngine) -> Void)? = nil, manage: ((ProviderEngine) -> Void)? = nil,
                localAccountPicker: ((ProviderEngine) -> AnyView)? = nil,
                @ViewBuilder brand: @escaping (String, String) -> Brand,
                @ViewBuilder common: @escaping (ProviderCommonSettings) -> Common) {
        self.model = model
        self.active = active
        self.showsUsage = showsUsage
        self.connectionID = connectionID
        self.addPath = addPath
        self.manage = manage
        self.localAccountPicker = localAccountPicker
        self.brand = brand
        self.common = common
    }

    public var body: some View {
        let target = model.host
        let request = active && showsUsage ? target.map {
            TokenUsageRequest(host: $0, connectionID: connectionID, period: period, revision: revision)
        } : nil
        let current = usage?.request == request ? usage : nil
        GeometryReader { bounds in
            let compact = bounds.size.width < 560 || typeSize.isAccessibilitySize
            VStack(alignment: .leading, spacing: showsUsage && !compact ? 20 : 8) {
                toolbar(compact: compact, width: bounds.size.width, current: current)
                if showsUsage && phone {
                    HStack { Spacer(); usageRefresh(compact: compact, current: current) }
                }
                if model.pendingHost != nil { pendingSwitch }
                if showsUsage {
                    if request == nil {
                        Text(strings("设备未连接，连接恢复后将自动更新")).foregroundStyle(.secondary)
                    } else if let current {
                        TokenUsagePanel(result: current, compact: compact, brand: brand)
                            .id(current.request)
                    } else {
                        ProgressView().controlSize(.small).accessibilityLabel(strings("正在加载用量"))
                    }
                } else {
                    configuration
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .task(id: request) {
            guard !Task.isCancelled else { return }
            usage = nil
            guard let request, let host = target else { return }
            let result = await TokenUsageResult.load(request, host: host)
            if !Task.isCancelled { usage = result }
        }
    }

    // Both pages keep the same picker and host, including the pending-draft guard.
    private func toolbar(compact: Bool, width: CGFloat, current: TokenUsageResult?) -> some View {
        let inline = phone && width >= 320 && typeSize <= .xLarge
        let layout = compact && !inline ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 6))
                             : AnyLayout(HStackLayout(spacing: 10))
        return layout {
            HStack(spacing: 0) {
                if showsUsage {
                    ProviderSegments(title: strings("统计范围"), expanded: phone) {
                        ForEach(TokenUsagePeriod.allCases, id: \.self) { item in
                            ProviderSegment(title: strings(item.title), selected: item == period, expanded: phone) { period = item }
                        }
                    }
                } else {
                    ProviderSegments(title: strings("执行引擎"), expanded: phone) {
                        ForEach([ProviderSettingsState.Section.engines, .quotas], id: \.self) { section in
                            ProviderSegment(title: strings(section == .engines ? "引擎配置" : "用量与额度"),
                                            selected: section == model.section, expanded: phone) {
                                if section != model.section { model.show(section) }
                            }
                        }
                    }.disabled(model.saving)
                }
                if !phone { Spacer(minLength: 0) }
            }
            HStack(spacing: 10) {
                if showsUsage && !phone { usageRefresh(compact: compact, current: current) }
                ProviderSettingsHostPicker(hosts: model.hosts, host: model.host, select: model.select)
                    .frame(width: phone ? (inline ? min(122, width / 3) : min(240, width)) : nil)
                    .frame(maxWidth: phone ? nil : (compact ? 172 : 220), alignment: .trailing)
                    .fixedSize(horizontal: !phone, vertical: false)
                    .disabled(model.saving || model.hosts.isEmpty)
                    .accessibilityIdentifier("settings.provider.host")
            }
        }
    }

    @ViewBuilder private func usageRefresh(compact: Bool, current: TokenUsageResult?) -> some View {
        if case let .loaded(data) = current?.content {
            let report = data.report
            Text(strings("更新于") + " " + report.localDate(report.asOfMs, locale: locale, timeOnly: compact))
                .font(.caption).foregroundStyle(.secondary).lineLimit(1).minimumScaleFactor(0.8)
        }
        Button { revision += 1 } label: {
            Image(systemName: "arrow.clockwise").frame(width: 16, height: 22)
        }
        .buttonStyle(.corptieAction)
        .accessibilityLabel(strings("刷新")).help(strings("刷新"))
        .disabled(!active || current == nil)
    }

    private var configuration: some View {
        VStack(alignment: .leading, spacing: 8) {
            if model.section == .quotas {
                HStack {
                    filter
                    Spacer()
                    if model.loading { ProgressView().controlSize(.small) }
                    Button { model.reload(refresh: true) } label: { Image(systemName: "arrow.clockwise") }
                        .buttonStyle(.corptieAction).accessibilityLabel(strings("刷新")).help(strings("刷新"))
                        .disabled(model.host == nil || model.loading || model.saving)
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
            if !phone { Divider() }
            GeometryReader { geometry in
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 4) {
                            if model.section == .engines {
                                engines
                                if let settings = model.common {
                                    common(settings).id(ObjectIdentifier(settings))
                                        .disabled(!active || model.loading || model.offline || model.saving)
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
