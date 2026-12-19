import SwiftUI
import CorptieConversation

/// The selection only controls visibility. It never changes the execution route.
struct ConsoleDeviceFilter: View {
    @ObservedObject var directory: DesktopProjectDirectory
    @State private var presented = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var hovered: String?

    private var title: String {
        guard let ids = directory.selection.ids else { return "全部设备" }
        if ids.count > 1 { return "\(ids.count) 台设备" }
        return directory.visibleHosts.first?.label ?? "本机"
    }

    var body: some View {
        if !directory.hosts.isEmpty || directory.discoveryError != nil {
            Button { presented.toggle() } label: {
                HStack(spacing: 5) {
                    Text(title).font(.system(size: 13, weight: .medium)).lineLimit(1).truncationMode(.middle)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 10, weight: .light))
                        .foregroundStyle(Color(nsColor: WorkbenchStyle.sidebarControlTint))
                        .rotationEffect(.degrees(presented ? 180 : 0))
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: presented)
                }
                .padding(.horizontal, 5).frame(height: 28).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel("筛选设备").accessibilityValue(title)
            .accessibilityIdentifier("project-outline-devices")
            .help(title)
            .conversationCard(isPresented: $presented, alignLeading: true) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Button("全部设备") { directory.selectDevices(nil) }.buttonStyle(.corptieInline)
                        Spacer()
                        Button { Task { await directory.discover() } } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 12, weight: .light))
                                .foregroundStyle(Color(nsColor: WorkbenchStyle.sidebarControlTint))
                                .frame(width: 24, height: 24)
                        }.buttonStyle(.corptieInline).accessibilityLabel("刷新设备")
                    }
                    Divider()
                    ScrollView {
                        VStack(spacing: 2) {
                            row(SidebarDeviceSelection.local, label: "本机")
                            ForEach(directory.hosts) { host in
                                row(host.id, label: host.label)
                            }
                        }
                    }.frame(height: min(320, CGFloat(directory.hosts.count + 1) * 32))
                    if let error = directory.discoveryError {
                        Text(error).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .padding(12).frame(width: 252)
                .modifier(DeviceFilterEntrance())
            }
        }
    }

    private func row(_ id: String, label: String) -> some View {
        let selection = directory.selection.ids ?? directory.availableIDs
        return HStack(spacing: 6) {
            Toggle(isOn: Binding(get: { selection.contains(id) }, set: { enabled in
                var next = selection
                if enabled { next.insert(id) } else { next.remove(id) }
                if !next.isEmpty { directory.selectDevices(next) }
            })) {
                Text(label).lineLimit(1).truncationMode(.middle)
            }.toggleStyle(.checkbox).disabled(selection == [id]).help(label)
            Spacer(minLength: 0)
            if directory.pages[id]?.loading == true {
                ProgressView().controlSize(.small)
            } else if let error = directory.pages[id]?.error {
                Image(systemName: "exclamationmark.circle").foregroundStyle(.orange).help(error)
            }
            Button("仅此") { directory.selectDevices([id]) }
                .buttonStyle(.corptieInline)
                .foregroundStyle(hovered == id ? Color.primary : Color.secondary)
                .accessibilityLabel("仅显示" + label)
        }
        .frame(height: 30).contentShape(Rectangle())
        .onHover { inside in hovered = inside ? id : nil }
    }
}

private struct DeviceFilterEntrance: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var visible = false

    func body(content: Content) -> some View {
        content
            .opacity(visible || reduceMotion ? 1 : 0)
            .scaleEffect(visible || reduceMotion ? 1 : 0.97, anchor: .topLeading)
            .onAppear { withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) { visible = true } }
    }
}
