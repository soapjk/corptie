import SwiftUI
import CorptieClientCore

public struct GlobalDeviceOption: Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let icon: DeviceIcon
    public let detail: String?
    public let routeDetail: String?
    public let routes: [DeviceConnectionRoute]
    public let state: DeviceConnectionState?
    public let issue: String?

    public init(id: String, name: String, icon: DeviceIcon = .computer, detail: String? = nil, routeDetail: String? = nil,
                routes: [DeviceConnectionRoute] = [], state: DeviceConnectionState? = nil, issue: String? = nil) {
        self.id = id
        self.name = name
        self.icon = icon
        self.detail = detail
        self.routeDetail = routeDetail
        self.routes = routes
        self.state = state
        self.issue = issue
    }

    var inlineDetail: String? {
        guard let detail, let routeDetail else { return detail ?? routeDetail }
        return detail + " · " + routeDetail
    }

    static func matching(_ query: String, in devices: [Self]) -> [Self] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if term.isEmpty { return devices }
        return devices.filter {
            $0.name.localizedStandardContains(term) || $0.inlineDetail?.localizedStandardContains(term) == true
                || $0.issue?.localizedStandardContains(term) == true
                || $0.routes.contains { $0.name.localizedStandardContains(term) }
        }
    }
}

/// Presentation only. In particular a search or an incomplete list must
/// never turn a missing device into a removal from the owner's selection.
@MainActor
public struct GlobalDeviceSelector: View {
    private let devices: [GlobalDeviceOption]
    @Binding private var selection: Set<String>?
    private let diameter: CGFloat
    private let refresh: (() -> Void)?
    private let retry: ((String) -> Void)?
    private let manageDevices: () -> Void
    @State private var presented = false
    @State private var pendingManagement = false

    public init(devices: [GlobalDeviceOption], selection: Binding<Set<String>?>,
                diameter: CGFloat, refresh: (() -> Void)? = nil, retry: ((String) -> Void)? = nil,
                manageDevices: @escaping () -> Void) {
        self.devices = devices
        _selection = selection
        self.diameter = diameter
        self.refresh = refresh
        self.retry = retry
        self.manageDevices = manageDevices
    }

    public var body: some View {
        #if os(iOS)
        if UIDevice.current.userInterfaceIdiom == .phone {
            trigger.sheet(isPresented: $presented, onDismiss: finishManagement) {
                PhoneDeviceFilter(devices: devices, selection: $selection, refresh: refresh, retry: retry,
                                  manageDevices: openManagement)
            }
        } else {
            card
        }
        #else
        card
        #endif
    }

    private var card: some View {
        trigger.conversationCard(isPresented: $presented, above: true, toggle: .circle,
                                 onMobileDismiss: finishManagement) { menu }
    }

    private func finishManagement() {
        guard pendingManagement else { return }
        pendingManagement = false
        manageDevices()
    }

    private var menu: some View {
        DeviceMenu(devices: devices, selection: $selection, refresh: refresh, retry: retry,
                   manageDevices: { openManagement() }) { presented = false }
            .deviceAccessCards()
    }

    private var trigger: some View {
        let (shown, remaining) = Self.preview(devices, selection: selection)
        let summary = selectionSummary(total: shown.count + remaining, first: shown.first)
        let hasIssue = Self.hasIssue(devices, selection: selection)
        return Button { presented.toggle() } label: {
            symbols(shown, remaining: remaining)
                .frame(width: diameter, height: diameter)
                .overlay(alignment: .topTrailing) {
                    if hasIssue {
                        Image(systemName: "exclamationmark.circle.fill")
                            .symbolRenderingMode(.palette)
                            .foregroundStyle(.black, .orange)
                            .font(.system(size: diameter * 0.3, weight: .bold))
                            .background(WorkbenchCanvasSurface.defaultColor, in: Circle())
                            .padding(2)
                            .accessibilityHidden(true)
                            .allowsHitTesting(false)
                    }
                }
                .contentShape(Circle())
        }
        .buttonStyle(.corptieCircle)
        .help(summary)
        .accessibilityLabel(Text("筛选设备", bundle: .module))
        .accessibilityValue(summary)
        .accessibilityHint(hasIssue ? Text("设备连接异常", bundle: .module) : Text(""))
    }

    static func hasIssue(_ devices: [GlobalDeviceOption], selection: Set<String>?) -> Bool {
        devices.contains { $0.issue != nil && (selection?.contains($0.id) ?? true) }
    }

    private func openManagement() {
        presented = false
        #if os(macOS)
        manageDevices()
        #else
        pendingManagement = true
        #endif
    }

    private func selectionSummary(total: Int, first: GlobalDeviceOption?) -> Text {
        if total == 0 { return Text("暂未发现设备", bundle: .module) }
        guard let first else { return Text("已选择 \(total) 台设备，暂未列出") }
        if selection != nil, total == 1 { return Text(first.name) }
        return selection == nil ? Text("全部设备，共 \(total) 台") : Text("已选择 \(total) 台设备")
    }

    @ViewBuilder private func symbols(_ shown: [GlobalDeviceOption], remaining: Int) -> some View {
        if shown.isEmpty {
            Image(systemName: remaining == 0 ? "desktopcomputer" : "exclamationmark.circle")
                .font(.system(size: diameter * 0.41, weight: .medium))
                .foregroundStyle(.secondary)
        } else {
            let count = shown.count + (remaining > 0 ? 1 : 0)
            let side = diameter * (count == 1 ? 0.68 : count == 2 ? 0.50 : 0.39)
            let step = diameter * 0.165
            ZStack {
                ForEach(0..<count, id: \.self) { index in
                    Group {
                        if index == shown.count {
                            Text("+\(remaining)")
                                .font(.system(size: side * 0.42, weight: .bold))
                                .lineLimit(1).minimumScaleFactor(0.55)
                                .padding(.horizontal, 2)
                                .frame(width: side, height: side)
                                .foregroundStyle(WorkbenchCanvasSurface.defaultColor)
                                .background(Color.primary, in: Circle())
                        } else {
                            DeviceBadge(id: shown[index].id, icon: shown[index].icon, side: side)
                        }
                    }
                    .overlay { Circle().strokeBorder(WorkbenchCanvasSurface.defaultColor, lineWidth: 1) }
                    .offset(Self.position(index, count: count, step: step))
                }
            }
        }
    }

    // The group stays centred in the same circle for one, two, three or more devices.
    private static func position(_ index: Int, count: Int, step: CGFloat) -> CGSize {
        switch count {
        case 1: return .zero
        case 2:
            let shift = index == 0 ? -step : step
            return CGSize(width: shift * 0.8, height: shift * 0.7)
        case 3:
            if index == 0 { return CGSize(width: 0, height: -step) }
            return CGSize(width: index == 1 ? -step : step, height: step * 0.8)
        default: return CGSize(width: index.isMultiple(of: 2) ? -step : step, height: index < 2 ? -step : step)
        }
    }

    static func preview(_ devices: [GlobalDeviceOption], selection: Set<String>?) -> (shown: [GlobalDeviceOption], remaining: Int) {
        let total = selection?.count ?? devices.count
        let limit = total > 4 ? 3 : total
        let shown: [GlobalDeviceOption]
        if let selection {
            shown = Array(devices.lazy.filter { selection.contains($0.id) }.prefix(limit))
        } else {
            shown = Array(devices.prefix(limit))
        }
        // Restored IDs can precede the directory entries that describe them.
        return (shown, total - shown.count)
    }

    static func toggling(_ id: String, in selection: Set<String>?, devices: [GlobalDeviceOption]) -> Set<String>? {
        let all = Set(devices.map(\.id))
        var next = selection ?? all
        if !next.insert(id).inserted { next.remove(id) }
        return next.isEmpty || next == all ? nil : next
    }
}

private struct DeviceMenu: View {
    @Environment(\.conversationStrings) private var strings
    let devices: [GlobalDeviceOption]
    @Binding var selection: Set<String>?
    let refresh: (() -> Void)?
    let retry: ((String) -> Void)?
    let manageDevices: () -> Void
    let close: () -> Void
    @State private var query = ""

    var body: some View {
        let rows = GlobalDeviceOption.matching(query, in: devices)
        VStack(spacing: 8) {
            HStack(spacing: 10) {
                Text("筛选设备", bundle: .module).font(.headline)
                Spacer()
                if let refresh {
                    Button(action: refresh) {
                        Image(systemName: "arrow.clockwise").frame(width: 32, height: 32).contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel(Text("刷新设备", bundle: .module))
                }
                #if os(macOS)
                DeviceManagementButton(action: manageDevices)
                #else
                Button(action: manageDevices) {
                    Image(systemName: "gearshape").frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel(Text("设备管理", bundle: .module))
                Button(strings("完成"), action: close).buttonStyle(.corptieAction)
                #endif
            }
            TextField(strings("搜索设备"), text: $query)
                .autocorrectionDisabled()
                .corptieTextField()
            Button { selection = nil } label: {
                HStack {
                    Image(systemName: "square.stack.3d.up")
                    Text("全部设备", bundle: .module)
                    Spacer()
                    if selection == nil { Image(systemName: "checkmark") }
                }
                .padding(.horizontal, 8).frame(minHeight: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.corptieRow(selected: selection == nil))
            .accessibilityAddTraits(selection == nil ? .isSelected : [])
            Divider()
            if rows.isEmpty {
                Text(devices.isEmpty ? strings("暂未发现设备") : strings("没有匹配的设备"))
                    .foregroundStyle(.secondary).padding(.vertical, 14)
            } else {
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(rows) { device in
                            VStack(alignment: .leading, spacing: 0) {
                                row(device)
                                if let issue = device.issue {
                                    DeviceFilterIssue(device: device, issue: issue, retry: retry)
                                        .padding(.horizontal, 8)
                                }
                            }
                        }
                    }
                }
                .frame(idealHeight: min(320, rows.reduce(CGFloat.zero) { $0 + ($1.issue == nil ? 54 : 110) }),
                       maxHeight: 320)
            }
        }
        .padding(12)
        #if os(macOS)
        .frame(width: 320)
        #else
        .frame(maxWidth: 360)
        #endif
    }

    private func row(_ device: GlobalDeviceOption) -> some View {
        let selected = selection?.contains(device.id) ?? true
        return HStack(spacing: 6) {
            Button {
                selection = GlobalDeviceSelector.toggling(device.id, in: selection, devices: devices)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: selected ? "checkmark.square.fill" : "square")
                        .accessibilityHidden(true)
                    DeviceBadge(id: device.id, icon: device.icon, side: 22)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 5) {
                            Text(device.name).lineLimit(1).truncationMode(.middle)
                            ForEach(device.routes, id: \.rawValue) { $0.indicator }
                        }
                        if let detail = device.inlineDetail, !detail.isEmpty {
                            HStack(spacing: 4) {
                                device.state?.indicator
                                Text(detail).foregroundStyle(.secondary).lineLimit(2)
                            }.font(.caption)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 8).frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.corptieRow(selected: selected && selection != nil))
            .accessibilityAddTraits(selected ? .isSelected : [])
            .help([device.name, device.inlineDetail].compactMap { $0 }.joined(separator: "\n"))
            Button { selection = [device.id] } label: {
                Text("仅此", bundle: .module).font(.callout).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel(Text("仅选择\(device.name)", bundle: .module))
        }
    }
}

struct DeviceFilterIssue: View {
    let device: GlobalDeviceOption
    let issue: String
    let retry: ((String) -> Void)?

    var body: some View {
        HStack(spacing: 8) {
            Label(issue, systemImage: "exclamationmark.circle")
                .font(.footnote).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let retry {
                Button { retry(device.id) } label: {
                    Text("重试", bundle: .module)
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .accessibilityValue(Text(verbatim: device.name))
                .accessibilityIdentifier("device-retry-\(device.id)")
            }
        }
    }
}
