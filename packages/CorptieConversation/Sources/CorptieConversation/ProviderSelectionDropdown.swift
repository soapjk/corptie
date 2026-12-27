import SwiftUI
import CorptieClientCore

/// Shares the existing account/program picker between onboarding and settings.
public struct ProviderSelectionDropdown<Rows: View>: View {
    private let title: String
    private let value: String
    private let compact: Bool
    private let showTitle: Bool
    private let icon: String?
    private let longList: Bool
    private let capsule: Bool
    @Binding private var isPresented: Bool
    private let rows: () -> Rows

    public init(title: String, value: String, compact: Bool, isPresented: Binding<Bool>,
                showTitle: Bool = true, icon: String? = nil, longList: Bool = false, capsule: Bool = false,
                @ViewBuilder rows: @escaping () -> Rows) {
        self.title = title
        self.value = value
        self.compact = compact
        self.showTitle = showTitle
        self.icon = icon
        self.longList = longList
        self.capsule = capsule
        self._isPresented = isPresented
        self.rows = rows
    }

    public var body: some View {
        #if os(macOS)
        trigger.conversationCard(isPresented: $isPresented, above: false, alignLeading: true) {
            choices.frame(width: 348)
        }
        #else
        trigger.frame(minHeight: 44).contentShape(Rectangle())
            .popover(isPresented: $isPresented) {
                choices.frame(idealWidth: 320, maxWidth: 340)
                    .presentationCompactAdaptation(.popover)
            }
        #endif
    }

    @ViewBuilder private var trigger: some View {
        let button = Button { isPresented.toggle() } label: {
            HStack(spacing: capsule ? 7 : 5) {
                if let icon { Image(systemName: icon).foregroundStyle(.secondary) }
                if showTitle { Text(title).fontWeight(.medium) }
                Text(verbatim: value).lineLimit(1).truncationMode(.middle)
                Image(systemName: "chevron.down").font(.caption2).foregroundStyle(.secondary)
            }
            .font(capsule ? .subheadline.weight(.medium) : .callout)
            .padding(.horizontal, capsule ? 10 : 5)
            .padding(.vertical, capsule ? 0 : (compact ? 3 : 5))
            .frame(maxWidth: capsule ? .infinity : nil, minHeight: capsule ? 40 : nil)
            #if os(iOS)
            .background {
                if capsule {
                    Capsule().fill(Color(uiColor: .secondarySystemGroupedBackground))
                        .overlay(Capsule().strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
                }
            }
            #endif
            .frame(minHeight: capsule ? 44 : nil)
            .contentShape(Rectangle())
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityLabel(title)
        .accessibilityValue(value)
        if capsule { button.buttonStyle(.corptieShaped) }
        else { button.buttonStyle(.corptieAttribute) }
    }

    @ViewBuilder private var choices: some View {
        Group {
            if longList {
                ScrollView { LazyVStack(alignment: .leading, spacing: 2) { rows() } }.frame(height: 306)
            } else {
                ViewThatFits(in: .vertical) {
                    VStack(alignment: .leading, spacing: 2) { rows() }.fixedSize(horizontal: false, vertical: true)
                    ScrollView { LazyVStack(alignment: .leading, spacing: 2) { rows() } }
                }
            }
        }
        .padding(8)
        .frame(maxHeight: 336)
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct ProviderMenuItem: View {
    let label: String
    var selected = false
    var detail: String?
    let choose: () -> Void

    var body: some View {
        Button(action: choose) {
            HStack(spacing: 8) {
                Image(systemName: "checkmark").opacity(selected ? 1 : 0).accessibilityHidden(true)
                Text(verbatim: label)
                Spacer(minLength: 4)
                if let detail { Text(verbatim: detail).font(.caption).foregroundStyle(.secondary) }
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 6)
            #if os(iOS)
            .frame(minHeight: 44)
            #endif
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieRow(selected: selected))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct ProviderEngineRow<Brand: View>: View {
    @Environment(\.conversationStrings) private var strings
    let model: ProviderSettingsState
    let engine: ProviderEngine
    let brand: Brand
    let addPath: (() -> Void)?
    let manage: (() -> Void)?
    let localAccountPicker: ((ProviderEngine) -> AnyView)?
    @State private var programs = false
    @State private var accounts = false
    @State private var enteringPath = false
    @State private var targetPath = ""

    private var selected: ProviderEngineSelection { model.selection(engine) }
    private var program: ProviderEngine.Program? { engine.programs.first { $0.id == selected.programId } }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) {
                    identity.frame(minWidth: 125, alignment: .leading)
                    pickers.fixedSize(horizontal: true, vertical: false)
                    Spacer(minLength: 4)
                    onOff
                }
                VStack(alignment: .leading, spacing: 3) {
                    HStack { identity; Spacer(); onOff }
                    ViewThatFits(in: .horizontal) {
                        pickers.fixedSize(horizontal: true, vertical: false)
                        VStack(alignment: .leading, spacing: 3) { programButton; accountButton }
                    }
                }
            }
            if enteringPath {
                Text(strings.format("%@ 上的程序绝对路径", model.host?.name ?? strings("目标设备"))).font(.caption).foregroundStyle(.secondary)
                HStack {
                    TextField("/usr/local/bin/…", text: $targetPath).textFieldStyle(.plain)
                        .font(.callout.monospaced()).padding(6)
                        .background(.quaternary, in: RoundedRectangle(cornerRadius: 5))
                    Button(strings("添加")) {
                        let path = targetPath.trimmingCharacters(in: .whitespacesAndNewlines)
                        enteringPath = false
                        Task { await model.chooseProgram(engineID: engine.id, path: path) }
                    }.buttonStyle(.corptieAction).disabled(targetPath.isEmpty)
                    Button(strings("取消")) { enteringPath = false }.buttonStyle(.corptieInline)
                }
            }
            if engine.controlled { Text("程序由运行环境指定", bundle: .module).font(.caption).foregroundStyle(.secondary) }
        }
        .padding(.vertical, 9)
        .disabled(model.saving || model.loading || model.offline || model.needsReview)
    }

    private var identity: some View {
        HStack(spacing: 5) {
            brand
            if model.catalog?.defaultProviderId == engine.id {
                Text("默认", bundle: .module).font(.caption2).foregroundStyle(.secondary)
            }
        }
    }

    private var pickers: some View {
        HStack(spacing: 7) { programButton; accountButton }
    }

    private var onOff: some View {
        Toggle(strings.format("启用 %@", engine.name), isOn: Binding(
            get: { selected.enabled ?? engine.enabled },
            set: { value in model.stage(engine) { $0.enabled = value } }))
            .toggleStyle(.switch).labelsHidden().controlSize(.small)
            .accessibilityLabel(strings.format("启用 %@", engine.name))
    }

    private var programButton: some View {
        ProviderSelectionDropdown(title: strings("执行程序"), value: program?.title ?? strings("未找到程序"),
                                  compact: true, isPresented: $programs, showTitle: false,
                                  longList: engine.programs.count > 5) {
            ForEach(engine.programs) { item in
                let chosen = selected.programId == item.id
                Button {
                    programs = false
                    model.stage(engine) { $0.programId = item.id }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark").opacity(chosen ? 1 : 0).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(item.title).font(.callout.weight(.medium))
                                Text(source(item)).foregroundStyle(.secondary)
                                if item.recommended && !engine.controlled { Text("最新", bundle: .module) }
                                if chosen && engine.programId != item.id { Text("待保存", bundle: .module) }
                                if item.effective { Text("当前生效", bundle: .module) }
                                else if item.id == engine.programId && item.state == "discovered" { Text("待生效", bundle: .module) }
                            }
                            .font(.caption)
                            Text(verbatim: item.path).lineLimit(1).truncationMode(.middle)
                                .font(.caption.monospaced()).foregroundStyle(.secondary)
                                .help(item.path).textSelection(.enabled)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(6)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieRow(selected: chosen))
                .accessibilityAddTraits(chosen ? .isSelected : [])
                .disabled(engine.controlled || item.state != "discovered")
            }
            if !engine.controlled {
                if !engine.programs.isEmpty { Divider() }
                Button {
                    programs = false
                    if let addPath { addPath() }
                    else { enteringPath = true }
                } label: {
                    Label(strings("添加指定路径"), systemImage: "plus").padding(7)
                }.buttonStyle(.corptieInline)
            }
        }
        .accessibilityIdentifier("provider.program.list")
    }

    private func source(_ item: ProviderEngine.Program) -> String {
        if item.sources.contains("bundled") { return "Corptie 内置" }
        if item.sources.contains("cli") { return "命令行" }
        if item.sources.contains("controlled") { return "环境指定" }
        return "指定路径"
    }

    private var accountTitle: String {
        if let account = engine.accounts.first(where: { $0.id == selected.accountId }) { return account.name }
        if let source = engine.sources.first(where: { $0.id == selected.sourceId }) { return source.name }
        if !engine.accounts.isEmpty { return "选择账号" }
        if !engine.sources.isEmpty { return "选择来源" }
        return "账号与来源"
    }

    @ViewBuilder private var accountButton: some View {
        if let localAccountPicker {
            localAccountPicker(engine)
        } else {
            accountChoices
        }
    }

    private var accountChoices: some View {
        ProviderSelectionDropdown(title: strings("账号与模型来源"), value: accountTitle, compact: true,
                                  isPresented: $accounts, showTitle: false, icon: "person.crop.circle",
                                  longList: engine.accounts.count + engine.sources.count > 6) {
            ForEach(engine.accounts) { item in
                ProviderMenuItem(label: item.name, selected: selected.accountId == item.id,
                                 detail: item.current ? "当前生效" : (item.selectable ? nil : "需重新授权")) {
                    accounts = false
                    model.stage(engine) { $0.accountId = item.id }
                }.disabled(!item.selectable)
            }
            ForEach(engine.sources) { item in
                ProviderMenuItem(label: item.name, selected: selected.sourceId == item.id,
                                 detail: item.available ? (engine.sourceId == item.id ? "当前生效" : nil) : "未找到来源") {
                    accounts = false
                    model.stage(engine) { $0.sourceId = item.id }
                }.disabled(!item.available)
            }
            if engine.accounts.isEmpty && engine.sources.isEmpty {
                Text("此设备没有可选择的账号或模型来源", bundle: .module).foregroundStyle(.secondary).padding(6)
            }
            if let manage {
                Divider()
                Button(strings("管理账号与来源")) { accounts = false; manage() }
                    .buttonStyle(.corptieAction).padding(5)
            }
        }
    }
}
