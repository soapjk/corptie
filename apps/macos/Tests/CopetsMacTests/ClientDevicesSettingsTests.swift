import Foundation
import SwiftUI
import Testing
import CorptieClientCore
import CorptieConversation
@testable import CorptieMac

struct ClientDevicesSettingsTests {
    @MainActor @Test func stoppedInspectionOffersStartAndNormalUpgradeWithoutForce() throws {
        let upgrade = BackendUpgradeController()
        let host = SSHConnectionResource(connectionId: "ssh-connection:" + UUID().uuidString,
            label: String(repeating: "远端设备", count: 15), hostIdentity: "pin", hostAlias: "example")
        let data = Data("""
        {"state":"available","inspectionId":"\(UUID())","offline":true,"adoption":false,"canInterruptApprovals":false,
         "current":{"version":"1.0.0","buildId":"installed"},"target":{"version":"1.0.1","buildId":"target"}}
        """.utf8)
        upgrade.applyInspection(try JSONDecoder().decode(BackendUpgradePacket.self, from: data))
        #expect(upgrade.canStart && upgrade.canUpgrade)
        let row = SavedSSHDeviceRow(host: host, mutual: false, directory: DesktopProjectDirectory(), upgrade: upgrade) {
            Issue.record("Layout must not initiate an action")
        }
        for scheme in [ColorScheme.light, .dark] {
            let view = NSHostingController(rootView: row.environment(\.colorScheme, scheme))
            let started = ContinuousClock.now
            for width: CGFloat in [660, 420, 660] {
                let size = view.sizeThatFits(in: NSSize(width: width, height: 400))
                #expect(size.width <= width + 1 && size.height > 0 && size.height < 180)
            }
            print("Stopped SSH row layouts:", started.duration(to: .now))
        }
        upgrade.requestUpgrade(host)
        #expect(upgrade.confirming && !upgrade.canStart)
        #expect(upgrade.forceTarget == nil)
        #expect(upgrade.warning.hasPrefix(L10n("后端已停止。升级后将自动启动新版本。")))
        upgrade.confirming = false
        #expect(upgrade.canStart)
        upgrade.invalidateStoppedInspection()
        #expect(!upgrade.canStart && !upgrade.canUpgrade)
    }

    @MainActor @Test func backendReadinessRespectsManualDisconnect() async throws {
        let suite = "SSHRecovery." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let directory = DesktopProjectDirectory(defaults: defaults)
        let host = SSHConnectionResource(connectionId: "ssh-connection:test", label: "host", hostIdentity: "pin", hostAlias: "alias")
        await directory.discover(loadProjects: false) { [.configured(host)] }
        directory.disconnect(host)
        directory.backendReady(host)
        await Task.yield()
        #expect(directory.intent(host) == .disconnected)
        #expect(directory.pages[host.id] == nil)
        #expect(directory.connection(to: .configured(host)) == nil)
    }

    @MainActor @Test func upgradeProgressSeparatesReusedBytesAndHidesStaleSpeedOnDisconnect() throws {
        let upgrade = BackendUpgradeController()
        func report(_ state: String, rate: Int64) throws {
            let data = try JSONSerialization.data(withJSONObject: [
                "state": state, "progress": 50, "receivedBytes": 1_000_000,
                "totalBytes": 2_000_000, "reusedBytes": 8_000_000, "bytesPerSecond": rate
            ] as [String: Any])
            upgrade.showProgress(try JSONDecoder().decode(BackendUpgradePacket.self, from: data))
        }
        try report("transferring", rate: 500_000)
        #expect(upgrade.message.contains("50%"))
        #expect(upgrade.message.contains("/s"))
        #expect(upgrade.message.contains(L10nFormat("已复用 %@", ByteCountFormatter.string(fromByteCount: 8_000_000, countStyle: .file))))
        try report("reconnecting", rate: 0)
        #expect(upgrade.message.contains("50%"))
        #expect(!upgrade.message.contains("/s"))
        #expect(upgrade.message.contains(L10n("连接暂时中断，恢复后将自动续传")))
    }

    @Test func pairingButtonRespectsListenerState() throws {
        let cases: [(String?, ClientDeviceInventory.PairingAction)] = [
            ("disabled", .enable), ("ready", .invite), (nil, .invite),
            ("error", .troubleshoot), ("preview", .unavailable), ("initializing", .unavailable),
            ("starting", .unavailable), ("future-state", .unavailable)
        ]
        for (state, action) in cases {
            var fields: [String: Any] = ["devices": [], "pending": []]
            fields["state"] = state
            let data = try JSONSerialization.data(withJSONObject: fields)
            let inventory = try JSONDecoder().decode(ClientDeviceInventory.self, from: data)
            #expect(inventory.pairingAction == action)
        }
    }

    @MainActor @Test func buttonsReflowWithoutInitiatingConnections() {
        var invocations = 0
        let buttons = DeviceAdditionButtons([
            .init(.ssh, title: "添加 SSH 主机", detail: "输入命令或选择 Host") { invocations += 1 },
            .init(.lan, title: "局域网配对", detail: "显示二维码供移动端扫描") { invocations += 1 },
            .init(.cloud, title: "Cloud 共享", detail: String(repeating: "正在恢复远程连接", count: 6),
                  isOn: .constant(true)) { invocations += 1 }
        ])
        for scheme in [ColorScheme.light, .dark] {
            let host = NSHostingController(rootView: buttons.environment(\.colorScheme, scheme))
            @MainActor func size(_ width: CGFloat) -> NSSize {
                host.sizeThatFits(in: NSSize(width: width, height: 1000))
            }
            let wide = size(760)
            let settings = size(660)
            let medium = size(500)
            let narrow = size(290)
            #expect(wide.width <= 761 && wide.height > 0 && wide.height < 100)
            #expect(settings.width <= 661 && settings.height == wide.height)
            #expect(medium.width <= 501 && medium.height > settings.height && medium.height < narrow.height)
            #expect(narrow.width <= 291 && narrow.height > 2 * wide.height)
            #expect(size(660) == settings)
        }
        #expect(invocations == 0)
    }

    @Test func matchedRoutesGroupByVerifiedKeyAndNeverByDisplayName() throws {
        let cloud = UUID()
        let data = Data("""
        {"devices":[
          {"id":"lan","name":"Phone","authSource":"local_pairing","revoked":false,"deviceKey":"paired"},
          {"id":"relay","name":"Phone","authSource":"cloud_account","revoked":false,
           "deviceKey":"paired","remoteAccess":true,"cloudDeviceId":"\(cloud)","activeRoute":"cloud"},
          {"id":"other","name":"Phone","authSource":"local_pairing","revoked":false},
          {"id":"old","name":"Phone","authSource":"local_pairing","revoked":true,"deviceKey":"paired"}
        ],"pending":[]}
        """.utf8)
        let groups = try JSONDecoder().decode(ClientDeviceInventory.self, from: data).pairedDevices
        #expect(groups.map(\.id) == ["paired", "other"])
        let linked = try #require(groups.first)
        #expect(linked.routes.map(\.id) == ["lan", "relay"])
        #expect(linked.routes.compactMap(\.cloudDeviceId) == [cloud])
        #expect(linked.routes.contains { $0.remoteAccess == true })
        #expect(!groups[1].routes.contains { $0.remoteAccess == true })
        #expect(linked.routes.compactMap(\.activeRoute) == ["cloud"])
    }

    @MainActor @Test func pairedIconsUseAuthenticatedRoutesAndActiveDirectoryOnly() throws {
        let phone = UUID(), tablet = UUID(), untyped = UUID(), revoked = UUID(), mac = UUID()
        func entry(_ id: UUID, _ extra: [String: Any]) -> [String: Any] {
            var value: [String: Any] = [
                "id": id.uuidString, "kind": "mobile", "relay": ["client": ["account"]], "displayName": "Renamed", "publicKeyAlgorithm": "X25519",
                "publicKey": "p", "authEpoch": 1, "createdAt": 0, "updatedAt": 0, "lastSeenAt": 0
            ]
            value.merge(extra) { _, new in new }
            return value
        }
        let data = try JSONSerialization.data(withJSONObject: [
            entry(phone, ["formFactor": "phone", "deviceIcon": "../bad.svg"]),
            entry(tablet, ["formFactor": "tablet", "deviceIcon": "mac-mini"]),
            entry(untyped, [:]), entry(revoked, ["revokedAt": 1, "deviceIcon": "ipad"]),
            entry(mac, ["kind": "mac", "relay": ["host": "account"], "deviceIcon": "mac-mini"])
        ])
        let devices = try JSONDecoder().decode([CloudDevice].self, from: data)
        let active = CloudRemoteAccessController.mobileDirectory(devices)
        #expect(Set(active.keys) == Set([phone, tablet, untyped]))
        let body = CloudRemoteAccessController.mobileSyncBody(active)
        let entries = try #require(body["activeCloudDevices"])
        #expect(entries.count == 3)
        #expect(entries.contains(["id": phone.uuidString.lowercased(), "deviceIcon": "iphone"]))
        #expect(entries.contains(["id": tablet.uuidString.lowercased(), "deviceIcon": "ipad"]))
        #expect(entries.contains(["id": untyped.uuidString.lowercased()]))

        let inventory = try JSONDecoder().decode(ClientDeviceInventory.self, from: Data("""
        {"devices":[
          {"id":"lan","name":"iPad","authSource":"local_pairing","revoked":false,"deviceKey":"paired"},
          {"id":"relay","name":"iPad","authSource":"cloud_account","revoked":false,
           "deviceKey":"paired","cloudDeviceId":"\(phone)"},
          {"id":"other","name":"iPad","authSource":"local_pairing","revoked":false,"deviceIcon":"../bad.svg"},
          {"id":"old","name":"iPad","authSource":"local_pairing","revoked":true,"deviceKey":"paired","deviceIcon":"ipad"}
        ],"pending":[]}
        """.utf8))
        let groups = inventory.pairedDevices
        try #require(groups.count == 2)
        var linked = groups[0]
        #expect(linked.icon(in: [:]) == .mobile)
        #expect(linked.icon(in: active) == .iphone)
        #expect(groups[1].icon(in: active) == nil)
        linked.routes[1].deviceIcon = .ipad
        #expect(linked.icon(in: active) == .ipad)
        linked.routes[0].deviceIcon = .iphone
        linked.routes.reverse()
        #expect(linked.icon(in: [:]) == .iphone)
    }

    @MainActor @Test func pairedDeviceBadgesKeepTheirSizeWhenTheModelArrives() {
        for scheme in [ColorScheme.light, .dark] {
            for icon: DeviceIcon? in [nil, .mobile, .iphone, .ipad] {
                let badge = DeviceBadge(id: "paired", icon: icon).environment(\.colorScheme, scheme)
                let host = NSHostingController(rootView: badge)
                let size = host.sizeThatFits(in: NSSize(width: 80, height: 80))
                #expect(size == NSSize(width: 24, height: 24))
            }
        }
    }

    @Test func deviceInventoryDecodesPendingAndRevokedWithoutCredentials() throws {
        let data = Data(#"{"devices":[{"id":"d","name":"iPad","revoked":true,"authSource":"local_pairing"}],"pending":[{"pairingId":"p","name":"New iPad","expiresAt":1}]}"#.utf8)
        let result = try JSONDecoder().decode(ClientDeviceInventory.self, from: data)
        #expect(result.devices.first?.revoked == true)
        #expect(result.pending.first?.id == "p")
    }

    @Test func settingsUseExplicitActionsAndLocalAuthenticatedManagement() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources/CopetsMac")
        let view = try String(contentsOf: root.appendingPathComponent("ClientDevicesSettingsView.swift"), encoding: .utf8)
        #expect(!view.contains("Menu(\"连接新设备\")"))
        #expect(view.contains(".sheet(item: $invite)"))
        #expect(!view.contains("showAdd") && !view.contains("showSharing"))
        #expect(!view.contains("showRegistrations") && !view.contains("host-read-invite"))
        #expect(view.contains("ProjectDirectorySettingsSection("))
        #expect(view.contains("isOn: canShare ? Binding("))
        #expect(view.contains("关闭局域网接入"))
        #expect(view.contains("操作其他设备"))
        #expect(view.contains("action: \"remote-access\""))
        #expect(view.contains("selectedSSHConnection = nil"))
        #expect(view.contains("guard endpoint.isLoopback"))
        #expect(view.contains("BackendTransport(endpoint: endpoint, bearerToken: secret)"))
        #expect(view.contains(".onDisappear { invite = nil }"))
        #expect(!view.contains("Timer"))
        #expect(!view.contains("UserDefaults"))
        #expect(view.contains("approved: false"))
        #expect(view.contains(".alert("))
        #expect(view.contains("cloudRevocation = device"))
        #expect(view.contains("撤销局域网访问…"))
        #expect(view.contains("action: \"revoke\", body: [\"deviceId\": id]"))
        #expect(view.contains("客户端提供的全部功能"))
        #expect(!view.contains("availablePermissions"))
        #expect(!view.contains("expectedPermissions"))
        #expect(!view.contains("device-permission-"))
    }
}
