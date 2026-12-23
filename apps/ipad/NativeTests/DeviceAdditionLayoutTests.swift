import CorptieClientCore
import CorptieConversation
import SwiftUI
import UIKit
import XCTest
@testable import CorptieMobile

@MainActor final class DeviceAdditionLayoutTests: XCTestCase {
    func testLocalRetryRemainsBoundToTheFailedHostAndDoesNotResizeOtherRows() throws {
        let gateway = PadConnection(fixtureData: { _ in throw ClientConnectionError.invalidResponse },
                                    fixtureBytes: { _ in throw ClientConnectionError.invalidResponse })
        let host = ClientSharedHost(hostId: UUID(), name: "Remote", scope: "workspace", principalId: UUID())
        let catalog = ClientSharedHost(hostId: UUID(), name: "Directory")
        let devices = PadWorkspaceDevice.directory(serverID: gateway.serverID, name: "Local",
                                                   paired: [:], shared: [host, catalog])
        let workbench = PadWorkbench()
        let workspace = PadWorkspace()
        workbench.update(devices, gateway: gateway, primary: workspace,
                         controls: PadControlStore(), avatars: PadProjectAvatarStore())
        let remote = workbench.devices[1], directory = workbench.devices[2]
        remote.workspace.realtimeReconnectFailed = true
        directory.failure = String(repeating: "远端目录无法读取 ", count: 8)
        XCTAssertNil(workbench.devices[0].remoteIssue)
        XCTAssertNotNil(remote.remoteIssue)
        for width: CGFloat in [210, 350, 680] {
            for scheme in [ColorScheme.light, .dark] {
                let host = UIHostingController(rootView: PadRemoteDeviceNotice(source: directory)
                    .environment(\.colorScheme, scheme).dynamicTypeSize(.accessibility2))
                let size = host.sizeThatFits(in: CGSize(width: width, height: 3000))
                XCTAssertLessThanOrEqual(size.width, width + 1)
                XCTAssertGreaterThanOrEqual(size.height, 44)
            }
        }
        directory.retryRemote()
        directory.retryRemote()
        XCTAssertEqual(directory.retry, 1)
        XCTAssertNil(directory.remoteIssue)
        XCTAssertNotNil(remote.remoteIssue)
        remote.retryRemote()
        XCTAssertEqual(remote.connection.recoveryRevision, 1)
        XCTAssertNil(remote.remoteIssue)
        XCTAssertFalse(workspace.realtimeReconnectFailed)
        XCTAssertEqual(gateway.recoveryRevision, 0)
        XCTAssertFalse(remote.connection.operationNotifications === gateway.operationNotifications)
    }

    func testRemoteAndPrimaryUseSeparateSelectionsAndRetireStaleGrants() throws {
        let gateway = PadConnection(fixtureData: { _ in throw ClientConnectionError.invalidResponse },
                                    fixtureBytes: { _ in throw ClientConnectionError.invalidResponse })
        let hostID = UUID()
        let relay = ClientSharedHost(hostId: hostID, name: "Linux", scope: "workspace", principalId: UUID())
        let current = PadWorkspace(), controls = PadControlStore(), avatars = PadProjectAvatarStore()
        let workbench = PadWorkbench()
        func install(_ host: ClientSharedHost) {
            let devices = PadWorkspaceDevice.directory(serverID: gateway.serverID, name: "Mac", paired: [:], shared: [host])
            workbench.update(devices, gateway: gateway, primary: current, controls: controls, avatars: avatars)
        }
        install(relay)
        XCTAssertEqual(workbench.devices.count, 2)
        let mac = workbench.devices[0], linux = workbench.devices[1]
        XCTAssertTrue(mac.workspace === current)
        XCTAssertFalse(linux.workspace === current)
        XCTAssertTrue(linux.ready)
        XCTAssertNotEqual(mac.key("same"), linux.key("same"))
        linux.workspace.selection = "same"
        workbench.selected = linux
        XCTAssertNil(current.selection)
        install(relay)
        XCTAssertTrue(workbench.selected === linux)
        XCTAssertTrue(workbench.source(for: linux.connection) === linux)
        install(.init(hostId: hostID, name: "Linux", scope: "workspace", principalId: UUID()))
        XCTAssertNil(workbench.selected)
        XCTAssertNil(workbench.source(for: linux.connection))
        XCTAssertNil(linux.workspace.selection)
        install(.init(hostId: hostID, name: "Linux"))
        XCTAssertFalse(workbench.devices[1].ready)
        XCTAssertNotNil(workbench.devices[1].directoryOnly)
    }

    func testProjectTitleKeepsDeviceTouchTargetAtPhoneAndSplitViewWidths() {
        let device = ProjectTitleDevice(id: "mini", icon: .macMini, name: String(repeating: "工作室的 Mac mini ", count: 10))
        let target = UIHostingController(rootView: ProjectTitleDeviceBadge(device))
            .sizeThatFits(in: CGSize(width: 360, height: 180))
        XCTAssertEqual(target.width, 44, accuracy: 1)
        XCTAssertEqual(target.height, 44, accuracy: 1)
        let name = "Corptie"
        let primary = ClientProjectTitle(name, maintenanceBranch: "trunk", maintenanceBranchIsMain: true)
        let secondary = ClientProjectTitle(name, maintenanceBranch: "release/long-term-maintenance/2026.12")
        for scheme in [ColorScheme.light, .dark] {
            for width in [CGFloat(280), 350, 680] {
                @MainActor func measure(_ title: ClientProjectTitle, type: DynamicTypeSize = .large) -> CGSize {
                    let row = ProjectOutlineHeaderRow(toggleExpanded: {}) {
                        Button(action: {}) {
                            HStack(spacing: 7) {
                                Color.clear.frame(width: 28, height: 28)
                                ProjectTitleLabel(title).lineLimit(1)
                            }
                        }.buttonStyle(ProjectOutlineTitleButtonStyle())
                        ProjectTitleDeviceBadge(device)
                    } discussion: { EmptyView() } actions: {
                        Color.clear.frame(width: 44, height: 44)
                    }
                    let host = UIHostingController(rootView: row.environment(\.colorScheme, scheme).dynamicTypeSize(type))
                    let size = host.sizeThatFits(in: CGSize(width: width, height: 800))
                    XCTAssertLessThanOrEqual(size.width, width + 1)
                    XCTAssertGreaterThanOrEqual(size.height, 44)
                    return size
                }
                XCTAssertEqual(measure(primary), measure(ClientProjectTitle(name)))
                XCTAssertEqual(measure(secondary).height, measure(primary).height, accuracy: 1)
                XCTAssertGreaterThan(measure(secondary, type: .accessibility2).height, measure(secondary).height)
            }
        }
    }

    func testButtonsFitPhoneSplitViewAndLargeType() {
        var calls = 0
        let buttons = DeviceAdditionButtons([
            .init(.lan, title: "扫码配对", detail: "同一局域网") { calls += 1 },
            .init(.cloud, title: "Cloud 连接", detail: "同一账号下的 Mac") { calls += 1 }
        ])
        for scheme in [ColorScheme.light, .dark] {
            @MainActor func measure(_ width: CGFloat, type: DynamicTypeSize = .large) -> CGSize {
                let host = UIHostingController(rootView: buttons
                    .environment(\.colorScheme, scheme).dynamicTypeSize(type))
                let size = host.sizeThatFits(in: CGSize(width: width, height: 1600))
                XCTAssertLessThanOrEqual(size.width, width + 1)
                XCTAssertGreaterThanOrEqual(size.height, 44)
                return size
            }
            let wide = measure(680)
            let phone = measure(350)
            let narrow = measure(280)
            XCTAssertLessThan(wide.height, phone.height)
            XCTAssertLessThan(phone.height, narrow.height)
            XCTAssertGreaterThan(measure(350, type: .accessibility2).height, phone.height)
        }
        XCTAssertEqual(calls, 0)
    }
}
