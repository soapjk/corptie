import Foundation
import SwiftUI
import Testing
import CorptieClientCore
import CorptieConversation
@testable import CorptieMac

struct ClientDevicesSettingsTests {
    @MainActor @Test func normalAndForcedUpgradesShareTheInspectedTarget() throws {
        let host = SSHConnectionResource(connectionId: "ssh-connection:" + UUID().uuidString,
            label: "Test", hostIdentity: "pin", hostAlias: "example")
        for (offline, adoption) in [(false, false), (true, false), (true, true)] {
            let upgrade = BackendUpgradeController()
            let inspection = UUID()
            let data = Data("""
            {"state":"available","inspectionId":"\(inspection)","offline":\(offline),"adoption":\(adoption),
             "canInterruptApprovals":false,"current":{"version":"1.0.0","buildId":\(adoption ? "null" : "\"installed\"")},
             "target":{"version":"1.0.1","buildId":"target"}}
            """.utf8)
            upgrade.applyInspection(try JSONDecoder().decode(BackendUpgradePacket.self, from: data))
            #expect(upgrade.canUpgrade)
            #expect(upgrade.canStart == (offline && !adoption))
            upgrade.requestUpgrade(host)
            let target = try #require(upgrade.forceTarget)
            #expect(target.inspection == inspection && target.operation == nil)
            #expect(upgrade.confirming && upgrade.forceConfirmation == nil)
            upgrade.dismissConfirmation()
            #expect(upgrade.forceTarget == nil)

            upgrade.requestUpgrade(host, policy: .interruptAll)
            #expect(upgrade.forceConfirmation == target)
            #expect(!upgrade.installing && !upgrade.canStart)
            let warning = offline
                ? "后端已停止。强制升级将跳过数据库中的任务状态检查，直接启动新版本。未完成的任务可能无法恢复。版本切换开始后无法取消。"
                : "安装包校验通过后将立即重启远端服务。这会中断该主机所有项目中正在执行的工作，未保存的进度可能丢失，待审批请求会失效。版本切换开始后无法取消。"
            #expect(upgrade.forceWarning == L10n(warning))
            if offline {
                upgrade.invalidateStoppedInspection()
                #expect(!upgrade.canStart && !upgrade.canUpgrade)
            } else {
                upgrade.dismissConfirmation()
            }
            #expect(upgrade.forceConfirmation == nil && !upgrade.confirming)
            upgrade.force(host, target: target)
            #expect(!upgrade.installing)
        }
    }

    @MainActor @Test func stoppedInspectionPairsTheUpgradeButtonsBeforeAndAfterSelection() async throws {
        _ = NSApplication.shared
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
        let content = NSHostingView(rootView: row.environment(\.accessibilityEnabled, true))
        content.sizingOptions = []
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 660, height: 400),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = content
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }

        func button(_ id: String, in node: NSObject) -> NSObject? {
            if node.responds(to: #selector(NSAccessibilityProtocol.accessibilityIdentifier)),
               node.value(forKey: "accessibilityIdentifier") as? String == id { return node }
            guard node.responds(to: #selector(NSAccessibilityProtocol.accessibilityChildren)) else { return nil }
            for child in node.value(forKey: "accessibilityChildren") as? [NSObject] ?? [] {
                if let match = button(id, in: child) { return match }
            }
            return nil
        }
        func pairedButtons(_ primary: String) async throws -> NSObject {
            content.layoutSubtreeIfNeeded()
            for _ in 0..<50 where button(primary, in: content) == nil { try await Task.sleep(for: .milliseconds(10)) }
            let normal = try #require(button(primary, in: content))
            let force = try #require(button("backend-upgrade-force", in: content))
            let left = try #require((normal as AnyObject).accessibilityFrame?())
            let right = try #require((force as AnyObject).accessibilityFrame?())
            #expect(left.width > 0 && right.width > 0 && left.maxX <= right.minX)
            #expect(abs(left.midY - right.midY) < 1)
            return normal
        }
        let request = try await pairedButtons("backend-upgrade-request")
        let pressed = (request as AnyObject).accessibilityPerformPress?()
        try #require(pressed == true)
        _ = try await pairedButtons("backend-upgrade-confirm")
        #expect(upgrade.confirming && !upgrade.canStart)
        #expect(upgrade.forceTarget != nil && upgrade.forceConfirmation == nil)
        #expect(upgrade.warning.hasPrefix(L10n("后端已停止。升级后将自动启动新版本。")))
        upgrade.dismissConfirmation()
        #expect(upgrade.canStart)
        _ = try await pairedButtons("backend-upgrade-request")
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

    @MainActor @Test(arguments: [ColorScheme.light, .dark], ["iPad", "iPhone 16 Pro"])
    func pairedDeviceNameKeepsItsWidthInGroupedForm(scheme: ColorScheme, name: String) async throws {
        _ = NSApplication.shared
        let group = ClientDeviceInventory.DeviceGroup(id: "paired", routes: [
            .init(id: "lan", name: name, revoked: false, activeRoute: nil, deviceKey: "paired",
                  createdAt: nil, authSource: "local_pairing"),
            .init(id: "cloud", name: name, revoked: false, activeRoute: nil, deviceKey: "paired",
                  remoteAccess: true, createdAt: nil, authSource: "cloud_account")
        ])
        var changes: [Bool] = []
        var textFrames: [CGRect] = []
        let row = PairedDeviceRow(group: group, sameName: false, icon: name == "iPad" ? .ipad : .iphone,
                                  busy: false, setRemoteAccess: { changes.append($0) }) {
            Button("Remove") { Issue.record("Resizing must not invoke menu actions") }
        }
        .backgroundPreferenceValue(Text.LayoutKey.self) { layouts in
            GeometryReader { proxy in
                let frames = layouts.compactMap { text -> CGRect? in
                    let origin = proxy[text.origin]
                    return text.layout.first?.typographicBounds.rect.offsetBy(dx: origin.x, dy: origin.y)
                }
                Color.clear.onChange(of: frames, initial: true) { _, value in textFrames = value }
            }
        }
        let content = NSHostingView(rootView: Form { Section { row } }
            .formStyle(.grouped).environment(\.colorScheme, scheme)
            .transaction { $0.disablesAnimations = true })
        content.sizingOptions = []
        let window = NSWindow(contentRect: .init(x: -10000, y: -10000, width: 640, height: 200),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = content
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }

        func switches(in view: NSView) -> [NSSwitch] {
            if let toggle = view as? NSSwitch { return [toggle] }
            return view.subviews.flatMap { switches(in: $0) }
        }
        let fullWidth = NSHostingController(rootView: Text(name).fixedSize())
            .sizeThatFits(in: NSSize(width: 640, height: 200)).width
        for width: CGFloat in [640, 328, 640] {
            window.setContentSize(NSSize(width: width, height: 200))
            content.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(60))
            content.layoutSubtreeIfNeeded()
            let controls = switches(in: content)
            try #require(controls.count == 1)
            let toggle = controls[0]
            let control = toggle.convert(toggle.bounds, to: content)
            let title = try #require(textFrames.first)
            let permission = try #require(textFrames.last)
            #expect(abs(title.width - fullWidth) <= 1, "Form at \(width): \(textFrames)")
            #expect(control.width > 0 && control.maxX <= width && toggle.isEnabled && toggle.state == .on)
            if width == 640 {
                #expect(abs(title.midY - permission.midY) < 2 && permission.minX > width / 2)
            } else {
                #expect(title.maxY < permission.minY)
            }
        }
        #expect(changes.isEmpty)
        let toggle = try #require(switches(in: content).first)
        let point = toggle.convert(NSPoint(x: toggle.bounds.midX, y: toggle.bounds.midY), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try #require(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: 1, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
            window.sendEvent(event)
        }
        try await Task.sleep(for: .milliseconds(60))
        #expect(changes == [false])
    }

    @MainActor @Test func longPairedDeviceNameFitsDuringResize() {
        let group = ClientDeviceInventory.DeviceGroup(id: "paired-1234", routes: [
            .init(id: "lan", name: String(repeating: "办公室的 iPad Pro ", count: 10), revoked: false,
                  activeRoute: "lan", deviceKey: nil, createdAt: nil, authSource: "local_pairing")
        ])
        let row = PairedDeviceRow(group: group, sameName: true, icon: .ipad, busy: true,
                                  setRemoteAccess: { _ in Issue.record("Unexpected permission change") }) {
            Button("Remove") {}
        }
        let host = NSHostingController(rootView: row)
        let start = ContinuousClock.now
        for width in stride(from: 660, through: 268, by: -8) {
            let size = host.sizeThatFits(in: NSSize(width: width, height: 300))
            #expect(size.width <= CGFloat(width) + 1 && size.height > 0 && size.height < 150)
        }
        print("Long paired device row, 50 layout proposals:", start.duration(to: .now))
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
        #expect(view.contains("action: \"workspace-files\", deviceID: item.id"))
        #expect(view.contains("item.workspaceFiles == true"))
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
