import SwiftUI
#if os(iOS)
import UIKit
#endif

/// Count the complete scope, including restored selections not yet in the directory.
/// A single search result is not necessarily the last selected device.
struct PhoneDeviceSelection {
    let total: Int
    let selected: Int
    let onlyID: String?

    init(devices: [GlobalDeviceOption], selection: Set<String>?) {
        if let selection {
            selected = selection.count
            total = devices.reduce(selection.count) { $0 + (selection.contains($1.id) ? 0 : 1) }
            onlyID = selection.count == 1 ? selection.first : nil
        } else {
            selected = devices.count
            total = devices.count
            onlyID = devices.count == 1 ? devices.first?.id : nil
        }
    }
}

#if os(iOS)
struct PhoneDeviceFilter: View {
    let devices: [GlobalDeviceOption]
    @Binding var selection: Set<String>?
    let refresh: (() -> Void)?
    let retry: ((String) -> Void)?
    let manageDevices: () -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.conversationStrings) private var strings
    @Environment(\.colorScheme) private var scheme
    @Environment(\.verticalSizeClass) private var heightClass
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var query = ""
    @State private var showMinimum = false

    private var scrollControls: Bool { typeSize.isAccessibilitySize || heightClass == .compact }

    // Size the initial detent for the directory, not each search. Let List handle
    // wrapped text and long inventories without measuring or mounting every row.
    private var detents: Set<PresentationDetent> {
        if scrollControls { return [.large] }
        if devices.isEmpty && selection == nil { return [.height(196), .large] }
        let rows = devices.prefix(4).reduce(CGFloat.zero) { height, device in
            height + 76 + (device.routeDetail == nil ? 0 : 20) + (device.issue == nil ? 0 : 52)
        }
        return [.height(min(560, 172 + max(64, rows))), .large]
    }

    var body: some View {
        let rows = GlobalDeviceOption.matching(query, in: devices)
        let scope = PhoneDeviceSelection(devices: devices, selection: selection)
        let controls = VStack(spacing: 0) {
            PhoneSearchField(prompt: strings("搜索设备"), query: $query, identifier: "device-filter-search")
                .textFieldStyle(.plain).font(.callout)
                .autocorrectionDisabled().textInputAutocapitalization(.never)
                .background(.primary.opacity(0.10), in: Capsule())
            if scope.total > 0 { summary(scope, matches: rows.count) }
        }
        VStack(spacing: 0) {
            header
            if !scrollControls { controls.padding(.horizontal, 16) }
            List {
                if scrollControls {
                    controls
                        .listRowInsets(EdgeInsets())
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }
                Section {
                    if rows.isEmpty {
                        Text(devices.isEmpty ? strings("暂未发现设备") : strings("没有匹配的设备"))
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, minHeight: 56)
                            .listRowBackground(Color.clear)
                    }
                    ForEach(rows) { device in
                        row(device, isOnly: scope.onlyID == device.id)
                            .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 10))
                            .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] + 72 }
                            .listRowBackground(scheme == .dark ? Color(white: 0.18) : Color.white)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(0)
            .contentMargins(.horizontal, 16, for: .scrollContent)
            .contentMargins(.vertical, 0, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
        }
        .onChange(of: query) { showMinimum = false }
        .onChange(of: selection) { showMinimum = false }
        .task(id: showMinimum) {
            guard showMinimum else { return }
            UIAccessibility.post(notification: .announcement, argument: strings("至少保留一台设备"))
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { showMinimum = false }
        }
        .presentationBackground(scheme == .dark ? Color(white: 0.12) : Color(uiColor: .systemGroupedBackground))
        .presentationDetents(detents)
        .presentationDragIndicator(.visible)
    }

    private var header: some View {
        HStack(spacing: 4) {
            HStack(spacing: 0) {
                Button(action: manageDevices) {
                    Image(systemName: "gearshape").font(.title3)
                        .frame(width: 38, height: 38).background(.primary.opacity(0.10), in: Circle())
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.corptieShaped)
                .accessibilityLabel(Text("设备管理", bundle: .module))
                if let refresh {
                    Button(action: refresh) {
                        Image(systemName: "arrow.clockwise").frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel(Text("刷新设备", bundle: .module))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text("筛选设备", bundle: .module).font(.headline)
                .multilineTextAlignment(.center).accessibilityAddTraits(.isHeader)
            Button { dismiss() } label: {
                Text("完成", bundle: .module).font(.subheadline.weight(.semibold))
                    .foregroundStyle(scheme == .dark ? Color.black : .white)
                    .padding(.horizontal, 16).frame(minHeight: 36)
                    .background(Color.primary, in: Capsule())
                    .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.corptieShaped)
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
        .padding(.horizontal, 16).padding(.top, 18).padding(.bottom, 12)
    }

    private func summary(_ scope: PhoneDeviceSelection, matches: Int) -> some View {
        let searching = !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return HStack {
            Group {
                if showMinimum {
                    Text("至少保留一台设备", bundle: .module)
                } else if searching {
                    Text("匹配 \(matches) 台 · 已选 \(scope.selected) / \(scope.total) 台", bundle: .module)
                } else if selection == nil {
                    Text("已选全部 \(scope.total) 台", bundle: .module)
                } else {
                    Text("已选 \(scope.selected) / \(scope.total) 台", bundle: .module)
                }
            }
            .foregroundStyle(showMinimum ? Color.primary : .secondary)
            Spacer(minLength: 4)
            if selection != nil {
                Button { selection = nil } label: {
                    Text(searching ? strings("全部设备") : strings("全选")).fontWeight(.semibold)
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
            }
        }
        .font(.subheadline)
        .padding(.horizontal, 8).frame(minHeight: 48)
    }

    private func row(_ device: GlobalDeviceOption, isOnly: Bool) -> some View {
        let selected = selection?.contains(device.id) ?? true
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0))
            : AnyLayout(HStackLayout(spacing: 6))
        return VStack(alignment: .leading, spacing: 0) {
            layout {
                Button {
                    guard !isOnly else { showMinimum = true; return }
                    selection = GlobalDeviceSelector.toggling(device.id, in: selection, devices: devices)
                } label: {
                    PhoneDeviceLabel(device: device, selected: selected)
                }
                .buttonStyle(.corptieRow)
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier("device-filter-row-\(device.id)")
                if !isOnly {
                    Button { selection = [device.id] } label: {
                        Text("仅此", bundle: .module).font(.footnote.weight(.medium))
                            .padding(.horizontal, 11).frame(minHeight: 30)
                            .background(.primary.opacity(0.11), in: Capsule())
                            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                    .fixedSize()
                    .buttonStyle(.corptieShaped)
                    .accessibilityLabel(Text("仅选择\(device.name)", bundle: .module))
                    .accessibilityIdentifier("device-filter-only-\(device.id)")
                }
            }
            if let issue = device.issue {
                DeviceFilterIssue(device: device, issue: issue, retry: retry).padding(.bottom, 8)
            }
        }
    }
}
#endif

struct PhoneDeviceLabel: View {
    let device: GlobalDeviceOption
    let selected: Bool
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let titleLayout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(spacing: 5))
        HStack(spacing: 8) {
            Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                .font(.system(size: 21)).foregroundStyle(selected ? Color.primary : .secondary)
                .frame(width: 22).accessibilityHidden(true)
            DeviceBadge(id: device.id, icon: device.icon, side: 34)
            VStack(alignment: .leading, spacing: 3) {
                titleLayout {
                    Text(device.name).font(.callout.weight(.medium)).lineLimit(2).truncationMode(.middle)
                    if !device.routes.isEmpty {
                        HStack(spacing: 4) {
                            ForEach(device.routes, id: \.rawValue) { $0.indicator }
                        }
                    }
                }
                if let detail = device.detail, !detail.isEmpty {
                    HStack(spacing: 6) {
                        if let state = device.state {
                            Circle().fill(state.tint).frame(width: 7, height: 7).accessibilityHidden(true)
                        }
                        Text(detail)
                    }
                    .font(.footnote).foregroundStyle(.secondary)
                }
                if let route = device.routeDetail {
                    Text(route).font(.footnote).foregroundStyle(.secondary)
                }
            }
            .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, minHeight: 76, alignment: .leading)
        .contentShape(Rectangle())
    }
}
