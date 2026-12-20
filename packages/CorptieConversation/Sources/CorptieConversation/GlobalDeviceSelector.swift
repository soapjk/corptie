import SwiftUI

public struct GlobalDeviceOption: Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let symbol: String
    public let detail: String?

    public init(id: String, name: String, symbol: String = "desktopcomputer", detail: String? = nil) {
        self.id = id
        self.name = name
        self.symbol = symbol
        self.detail = detail
    }

    static func matching(_ query: String, in devices: [Self]) -> [Self] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if term.isEmpty { return devices }
        return devices.filter {
            $0.name.localizedStandardContains(term) || $0.detail?.localizedStandardContains(term) == true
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
    @State private var presented = false

    public init(devices: [GlobalDeviceOption], selection: Binding<Set<String>?>,
                diameter: CGFloat, refresh: (() -> Void)? = nil) {
        self.devices = devices
        _selection = selection
        self.diameter = diameter
        self.refresh = refresh
    }

    private var count: Int { selection?.count ?? devices.count }

    public var body: some View {
        trigger
            .accessibilityLabel("筛选设备")
            .accessibilityValue(Text(selection == nil ? "全部设备，共 \(count) 台" : "已选择 \(count) 台设备"))
            .conversationCard(isPresented: $presented, above: true) {
                DeviceMenu(devices: devices, selection: $selection, refresh: refresh) { presented = false }
            }
    }

    private var trigger: some View {
        Button { presented.toggle() } label: {
            symbols
                .frame(width: diameter, height: diameter)
                .contentShape(Circle())
        }
        .buttonStyle(.corptieCircle)
        .help(selection == nil ? "全部设备" : "筛选设备")
    }

    @ViewBuilder private var symbols: some View {
        if let selection, !selection.isEmpty {
            let shown = Self.preview(devices, selection: selection)
            let remaining = selection.count - shown.count
            let count = shown.count + (remaining > 0 ? 1 : 0)
            let side = diameter * (count == 1 ? 0.68 : count == 2 ? 0.50 : 0.39)
            let step = diameter * 0.165
            ZStack {
                ForEach(0..<count, id: \.self) { index in
                    let more = index == shown.count
                    Group {
                        if more {
                            Text("+\(remaining)")
                                .font(.system(size: side * 0.42, weight: .bold))
                                .lineLimit(1).minimumScaleFactor(0.55)
                                .padding(.horizontal, 2)
                        } else {
                            Image(systemName: shown[index].symbol)
                                .font(.system(size: side * 0.45, weight: .semibold))
                        }
                    }
                    .frame(width: side, height: side)
                    .foregroundStyle(more ? WorkbenchCanvasSurface.defaultColor : Color.white)
                    .background(more ? Color.primary : Self.colors[index], in: Circle())
                    .overlay { Circle().strokeBorder(WorkbenchCanvasSurface.defaultColor, lineWidth: 1) }
                    .offset(Self.position(index, count: count, step: step))
                }
            }
        } else {
            Image(systemName: "square.stack.3d.up")
                .font(.system(size: diameter * 0.41, weight: .medium))
                .foregroundStyle(.primary)
        }
    }

    private static let colors: [Color] = [.indigo, Color(red: 0, green: 0.52, blue: 0.50),
                                           Color(red: 0.87, green: 0.39, blue: 0.10), .purple]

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

    static func preview(_ devices: [GlobalDeviceOption], selection: Set<String>?) -> [GlobalDeviceOption] {
        guard let selection else { return [] }
        return Array(devices.lazy.filter { selection.contains($0.id) }.prefix(selection.count == 4 ? 4 : 3))
    }

    static func toggling(_ id: String, in selection: Set<String>?, devices: [GlobalDeviceOption]) -> Set<String>? {
        let all = Set(devices.map(\.id))
        var next = selection ?? all
        if !next.insert(id).inserted { next.remove(id) }
        return next.isEmpty || next == all ? nil : next
    }
}

private struct DeviceMenu: View {
    let devices: [GlobalDeviceOption]
    @Binding var selection: Set<String>?
    let refresh: (() -> Void)?
    let close: () -> Void
    @State private var query = ""

    var body: some View {
        let rows = GlobalDeviceOption.matching(query, in: devices)
        VStack(spacing: 8) {
            HStack(spacing: 10) {
                Text("筛选设备").font(.headline)
                Spacer()
                if let refresh {
                    Button(action: refresh) {
                        Image(systemName: "arrow.clockwise").frame(width: 32, height: 32).contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel("刷新设备")
                }
                Button("完成", action: close).buttonStyle(.corptieAction)
            }
            TextField("搜索设备", text: $query)
                .autocorrectionDisabled()
                .corptieTextField()
            Button { selection = nil } label: {
                HStack {
                    Image(systemName: "square.stack.3d.up")
                    Text("全部设备")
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
                Text(devices.isEmpty ? "暂未发现设备" : "没有匹配的设备")
                    .foregroundStyle(.secondary).padding(.vertical, 14)
            } else {
                ScrollView {
                    LazyVStack(spacing: 2) {
                        ForEach(rows) { device in row(device) }
                    }
                }
                .frame(idealHeight: min(320, CGFloat(rows.count) * 54), maxHeight: 320)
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
                    Image(systemName: device.symbol).frame(width: 18).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(device.name).lineLimit(1).truncationMode(.middle)
                        if let detail = device.detail, !detail.isEmpty {
                            Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 8).frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.corptieRow(selected: selected && selection != nil))
            .accessibilityAddTraits(selected ? .isSelected : [])
            .help([device.name, device.detail].compactMap { $0 }.joined(separator: "\n"))
            Button { selection = [device.id] } label: {
                Text("仅此").font(.callout).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel(Text("仅选择\(device.name)"))
        }
    }
}
