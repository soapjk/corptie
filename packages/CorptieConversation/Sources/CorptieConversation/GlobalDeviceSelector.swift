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
    private let compact: Bool
    private let refresh: (() -> Void)?
    @State private var presented = false

    public init(devices: [GlobalDeviceOption], selection: Binding<Set<String>?>,
                compact: Bool, refresh: (() -> Void)? = nil) {
        self.devices = devices
        _selection = selection
        self.compact = compact
        self.refresh = refresh
    }

    private var count: Int { selection?.count ?? devices.count }

    public var body: some View {
        trigger
            .accessibilityLabel("筛选设备")
            .accessibilityValue(Text(selection == nil ? "全部设备，共 \(count) 台" : "已选择 \(count) 台设备"))
            .conversationCard(isPresented: $presented) {
                DeviceMenu(devices: devices, selection: $selection, refresh: refresh) { presented = false }
            }
    }

    @ViewBuilder private var trigger: some View {
        if compact {
            Button { presented.toggle() } label: {
                HStack(spacing: 4) {
                    symbols
                    Text("\(count)").font(.system(size: 11, weight: .medium).monospacedDigit())
                    Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 6)
                .frame(height: 28)
                .background(.primary.opacity(0.055), in: RoundedRectangle(cornerRadius: 6))
                .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(.primary.opacity(0.1)) }
                .contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .help(selection == nil ? "全部设备" : "筛选设备")
        } else {
            Button { presented.toggle() } label: {
                symbols.frame(width: 44, height: 44)
                    .background(.primary.opacity(0.065), in: Circle())
                    .overlay(alignment: .topTrailing) {
                        Text("\(count)").font(.system(size: 10, weight: .semibold).monospacedDigit())
                            .foregroundStyle(WorkbenchCanvasSurface.defaultColor)
                            .padding(.horizontal, 3).frame(minWidth: 15, minHeight: 15)
                            .background(Color.primary, in: Capsule())
                    }
                    .contentShape(Circle())
            }
            .buttonStyle(.corptieCircle)
        }
    }

    private var symbols: some View {
        let shown = Self.preview(devices, selection: selection)
        return HStack(spacing: compact ? -5 : -7) {
            if shown.isEmpty {
                Image(systemName: "desktopcomputer").font(.system(size: 13))
            }
            ForEach(shown) { option in
                Image(systemName: option.symbol)
                    .font(.system(size: 11, weight: .medium))
                    .frame(width: 18, height: 18)
                    .background(WorkbenchCanvasSurface.defaultColor, in: Circle())
            }
        }
        .accessibilityHidden(true)
    }

    static func preview(_ devices: [GlobalDeviceOption], selection: Set<String>?) -> [GlobalDeviceOption] {
        Array(devices.lazy.filter { selection?.contains($0.id) ?? true }.prefix(3))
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
