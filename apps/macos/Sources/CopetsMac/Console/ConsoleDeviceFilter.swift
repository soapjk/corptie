import Combine
import SwiftUI
import CorptieConversation
import CorptieClientCore

extension DesktopProjectDirectory {
    func sshStatus(_ host: SSHConnectionResource) -> (text: String, state: DeviceConnectionState?) {
        if connection(to: .configured(host)) != nil { return (L10n("已连接"), .online) }
        if pages[host.id]?.loading == true { return (L10n("正在连接"), .connecting) }
        if intent(host) == .disconnected { return (L10n("已手动断开"), nil) }
        if pages[host.id]?.error != nil { return (L10n("暂时无法连接"), nil) }
        return (L10n("待连接"), nil)
    }
}

/// Only the persistent bottom bar owns discovery. Other pages consume the
/// shared directory without subscribing to individual session changes.
struct ConsoleDeviceFilter: View {
    @ObservedObject var directory: DesktopProjectDirectory
    var loadProjects = true
    @State private var online = BackendClient.shared.isOnline

    private var options: [GlobalDeviceOption] {
        var options = [GlobalDeviceOption(id: DesktopProjectDirectory.localID, name: L10n("本机"), icon: .local,
            detail: directory.discoveryError ?? (directory.discovering ? L10n("正在加载设备…") : nil))]
        for host in directory.hosts {
            let route: DeviceConnectionRoute
            let status: (text: String, state: DeviceConnectionState?)
            switch host {
            case .configured(let ssh):
                route = .ssh
                status = directory.sshStatus(ssh)
            case .shared:
                route = .relay
                status = directory.connection(to: host) == nil ? (L10n("待连接"), nil) : (L10n("已连接"), .online)
            }
            let error = directory.pages[host.id]?.error ?? directory.pages[DesktopProjectDirectory.chatsKey(host.id)]?.error
            let detail = error.map { status.text + " · " + $0 } ?? status.text
            options.append(.init(id: host.id, name: host.label, icon: host.deviceIcon, detail: detail,
                                 routes: [route], state: status.state))
        }
        return options
    }

    var body: some View {
        GlobalDeviceSelector(devices: options, selection: Binding(
            get: { directory.selection.ids },
            set: { directory.selectDevices($0, loadProjects: loadProjects) }
        ), diameter: MainWindowNavigationRail.height, refresh: {
            Task { await directory.discover(loadProjects: loadProjects) }
        }, manageDevices: {
            AppTabRouter.shared.pendingSettingsTab = .devices
            AppTabRouter.shared.selectTab(.settings)
        })
        .accessibilityIdentifier("project-outline-devices")
        .onReceive(BackendClient.shared.$isOnline.removeDuplicates()) { online = $0 }
        .onChange(of: online, initial: true) { wasOnline, online in
            guard online else { return }
            // Discovery belongs to the directory and survives a tab switch.
            Task { await directory.discover(loadProjects: loadProjects, refresh: !wasOnline) }
        }
        .onChange(of: loadProjects) { _, load in
            guard load, online else { return }
            // A selection made in Worktrees or Automations can need project data on return.
            Task { await directory.discover(loadProjects: true, refresh: false) }
        }
    }
}

/// The workspace relay has no management route for these inventories.
struct DesktopLocalInventoryNotice: View {
    let coverage: DesktopDeviceCoverage
    let title: String

    var body: some View {
        if coverage.remote {
            if coverage.local {
                Label(L10nFormat("%@仅支持本机，未列出远端设备。", title), systemImage: "info.circle")
                    .font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(10)
            } else {
                ContentUnavailableView(L10nFormat("所选设备不支持%@", title), systemImage: "desktopcomputer",
                    description: Text(L10n("请在底部设备筛选中选择本机。")))
            }
        }
    }
}

struct DesktopDeviceConnection: View {
    let host: ProjectDevice
    let directory: DesktopProjectDirectory

    var body: some View {
        HStack(spacing: 6) {
            ProjectDeviceBadge(name: host.label)
            let page = directory.pages[host.id]
            if page?.loading == true {
                ProgressView().controlSize(.small)
            } else {
                Button(L10n(page?.error == nil ? "连接设备" : "重试连接")) {
                    Task { await directory.load(host.id, connect: true) }
                }
                .buttonStyle(.corptieLink)
                .help(page?.error ?? host.label)
            }
        }
    }
}

struct DesktopArchiveHeading: View {
    let host: ProjectDevice
    let directory: DesktopProjectDirectory

    var body: some View {
        let key = DesktopProjectDirectory.archiveKey(host.id)
        if directory.connection(to: host) == nil {
            DesktopDeviceConnection(host: host, directory: directory)
        } else {
            HStack(spacing: 6) {
                ProjectDeviceBadge(name: host.label)
                Text(L10n("归档 · 只读")).font(.caption).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                if directory.pages[key]?.loading == true {
                    ProgressView().controlSize(.small)
                } else {
                    Button { Task { await directory.load(key) } } label: {
                        Image(systemName: "arrow.clockwise").frame(width: 24, height: 24)
                    }.buttonStyle(.corptieInline).accessibilityLabel(L10n("刷新归档"))
                }
            }
            .help(L10n("远端仅提供归档摘要，请在对应设备恢复或删除。"))
            .onAppear {
                if directory.pages[key] == nil { Task { await directory.load(key) } }
            }
        }
    }
}

struct DesktopArchiveSummary: View {
    let item: ClientSession

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(item.title).font(.body).lineLimit(1)
            Text(item.summary?.isEmpty == false ? item.summary ?? "" : item.updatedAt)
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .help([item.title, item.summary, item.updatedAt].compactMap { $0 }.joined(separator: "\n"))
        .accessibilityElement(children: .combine)
    }
}
