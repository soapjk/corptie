import Foundation
import SwiftUI
import Testing
import CorptieConversation
@testable import CorptieMac

struct ClientDevicesSettingsTests {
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
