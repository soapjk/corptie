import AppKit
import Combine
import SwiftUI
import CorptieConversation
import CorptieClientCore

extension DesktopProjectDirectory {
    func sshStatus(_ host: SSHConnectionResource) -> (text: String, state: DeviceConnectionState?) {
        if connection(to: .configured(host)) != nil {
            if pages[host.id]?.error != nil { return (L10n("Reconnecting"), .connecting) }
            return pages[host.id]?.loaded == true ? (L10n("已连接"), .online) : (L10n("正在同步"), .connecting)
        }
        if pages[host.id]?.loading == true { return (L10n("正在连接"), .connecting) }
        if intent(host) == .disconnected { return (L10n("已手动断开"), nil) }
        if pages[host.id]?.error != nil { return (L10n("暂时无法连接"), nil) }
        return (L10n("待连接"), nil)
    }
}

/// The persistent bottom bar owns device discovery across tab switches.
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
            case .shared, .cloud:
                route = host.isCloud ? .cloud : .relay
                status = directory.connection(to: host) == nil ? (L10n("待连接"), nil)
                    : directory.pages[host.id]?.loaded == true ? (L10n("已连接"), .online) : (L10n("正在同步"), .connecting)
            }
            let error = directory.pages[host.id]?.error ?? directory.pages[host.id]?.eventsUpdate
                ?? directory.pages[DesktopProjectDirectory.archiveKey(host.id)]?.error
            options.append(.init(id: host.id, name: host.label, icon: host.deviceIcon, detail: status.text,
                                 routes: [route], state: status.state, issue: error))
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
        .onReceive(CloudRemoteAccessController.shared.$devices.map { devices in
            devices.filter { $0.requiresHostApproval && $0.revokedAt == nil }
        }.removeDuplicates().dropFirst()) { _ in
            Task { await directory.discover(loadProjects: loadProjects) }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            Task { await CloudRemoteAccessController.shared.loadAccountDevicesIfNeeded(force: true) }
        }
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
                Button(L10n("连接设备")) {
                    Task { await directory.load(host.id, connect: true) }
                }
                .buttonStyle(.corptieLink)
                .help(page?.error ?? host.label)
            }
        }
    }
}

struct DesktopArchivePagination: View {
    @ObservedObject var directory: DesktopProjectDirectory
    var body: some View {
        ForEach(directory.archiveSources, id: \.self) { host in
            let key = DesktopProjectDirectory.archiveKey(host)
            if let page = directory.pages[key], !page.loading, page.cursor != nil {
                Button(L10n("加载更多")) { Task { await directory.load(key, next: true) } }
                    .buttonStyle(.corptieLink)
            }
        }
        .task(id: directory.archiveSources) {
            for id in directory.archiveSources where directory.pages[DesktopProjectDirectory.archiveKey(id)] == nil {
                Task { await directory.load(DesktopProjectDirectory.archiveKey(id)) }
            }
        }
    }
}
