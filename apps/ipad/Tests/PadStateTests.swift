import Foundation
import Testing
import CorptieClientCore
import CorptieConversation
@testable import CorptieMobileState

// Keep the inventory row and logical route distinct. Commands address the
// latter while the paired host can acknowledge the resolved row.
func padBoundSession(_ id: String, logicalID: String, workerSessionID: String? = nil,
                     projectID: String? = nil, routingVersion: Int = 1) throws -> ClientSession {
    var fields: [String: Any] = ["id": id, "logicalSessionId": logicalID, "title": id,
        "sessionKind": projectID == nil ? "assistantChat" : "worker", "routingVersion": routingVersion,
        "executionStatus": "idle", "updatedAt": "now"]
    fields["workerSessionId"] = workerSessionID
    fields["projectId"] = projectID
    return try JSONDecoder().decode(ClientSession.self, from: JSONSerialization.data(withJSONObject: fields))
}

@MainActor
extension PadWorkspace {
    func installCommandSession(_ id: String = "session:a", logicalID: String = "logical:a") throws {
        sessions = [try padBoundSession(id, logicalID: logicalID)]
        rebuildGroups()
        selection = id
    }
}

@MainActor
struct PadStateTests {
    @Test func conversationTitlesKeepOneLineWithFixedPhoneAndScalableWideHeaders() throws {
        let mobile = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let app = try String(contentsOf: mobile.appendingPathComponent("Sources/CorptieMobileApp.swift"), encoding: .utf8)
        let phone = try #require(app.components(separatedBy: "private func phoneConversationTitle(").dropFirst().first)
            .components(separatedBy: "private func conversationTitleButton")[0]
        #expect(phone.contains(".font(PadPhoneTypography.navigationTitle).lineLimit(1)"))
        #expect(phone.contains(".truncationMode(.tail)"))
        #expect(!phone.contains(".minimumScaleFactor("))
        #expect(phone.contains(".font(PadPhoneTypography.navigationSubtitle)"))
        let files = [(mobile.appendingPathComponent("Sources/CorptieMobileApp.swift"), "Text(title)"),
                     (mobile.deletingLastPathComponent().appendingPathComponent("macos/Sources/CopetsMac/Conversation/ConversationHeader.swift"), "Text(selectedTitle)")]
        for (file, marker) in files {
            let source = try String(contentsOf: file, encoding: .utf8)
            let title = try #require(source.components(separatedBy: marker).dropFirst().first)
                .components(separatedBy: ".multilineTextAlignment")[0]
            #expect(title.contains(".lineLimit(1)"))
            #expect(title.contains(".minimumScaleFactor(0.75)"))
            #expect(title.contains(".truncationMode(.tail)"))
            #expect(!title.contains(".fixedSize("))
        }
    }

    @Test func composerUsageShowsUsedOrRemainingCountersWithoutInventingMissingValues() {
        let first = ClientSessionUsage.Context(usedTokens: 25, contextWindow: 100, remainingTokens: nil, usedPercent: nil)
        let second = ClientSessionUsage.Context(usedTokens: nil, contextWindow: 100, remainingTokens: 75, usedPercent: nil)
        let empty = ClientSessionUsage.Context(usedTokens: nil, contextWindow: 100, remainingTokens: nil, usedPercent: nil)
        #expect(first.displayValues?.percent == 25)
        #expect(second.displayValues?.percent == 25)
        #expect(empty.displayValues == nil)
    }

    @Test func composerQuotaDetailsUseTapAndFixedFourRows() throws {
        let sources = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources")
        let source = try String(contentsOf: sources.appendingPathComponent("PadThreadMetaView.swift"), encoding: .utf8)
        let header = try #require(source.components(separatedBy: "struct PadComposerUsage: View").first)
        #expect(header.contains("ConversationHeaderStatusRow("))
        #expect(!header.contains("selectedSessionUsage"))
        let composer = try String(contentsOf: sources.appendingPathComponent("PadComposer.swift"), encoding: .utf8)
        #expect(composer.contains("PadComposerUsage(connection: connection, workspace: workspace, sessionID: sessionID"))
        #expect(!composer.contains("PadThreadMetaView("))
        #expect(source.contains("Button(action: presentQuotaDetails)"))
        #expect(source.contains("isPresented: $isResetNoticePresented, mobileAlignment: .bottom"))
        #expect(composer.contains("isPresented: $isPresented, mobileAlignment: .bottom"))
        #expect(!source.contains("focusComposer()"))
        #expect(!source.contains("isResetNoticePresented.toggle()"))
        #expect(source.contains("loadingText: PadL10n(\"正在刷新\")"))
        #expect(source.contains("refreshedText: PadL10n(\"已刷新\"), fixedWidth: 280, rowHeight: 16"))
        #expect(source.contains("?? PadL10n(\"已存额度重置：暂不可用\")"))
        #expect(source.contains(": PadL10n(\"过期时间：暂无可用额度重置\")"))
    }

    @Test func inactiveComposerChromeUsesBackgroundFocusWithoutCompetingParentTap() throws {
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/PadComposer.swift"), encoding: .utf8)
        #expect(source.contains("ComposerActionGlyph(systemName: \"plus\""))
        #expect(source.contains("ComposerActionSurface(canStop: canStop)"))
        #expect(!source.contains("padComposerFocus"))
        #expect(source.contains("Button { editor.focus() } label:"))
        #expect(!source.contains(".simultaneousGesture(TapGesture()"))
    }

    @Test func optionalTabsKeepRequiredPagesAndPersistWithinThePhoneLimit() throws {
        let name = "tab-preferences-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let preferences = PadTabPreferences(defaults: defaults)
        #expect(preferences.visibleTabs == [.workspace, .automations, .worktrees, .resources, .settings])
        preferences.setEnabled(.automations, false)
        #expect(preferences.visibleTabs == [.workspace, .worktrees, .resources, .settings])
        #expect(preferences.contains(.workspace))
        #expect(preferences.contains(.settings))
        preferences.setEnabled(.workspace, false)
        preferences.setEnabled(.settings, false)
        #expect(preferences.visibleTabs.first == .workspace)
        #expect(preferences.visibleTabs.last == .settings)
        let restored = PadTabPreferences(defaults: defaults)
        #expect(restored.visibleTabs == preferences.visibleTabs)
        restored.restoreDefaults()
        #expect(restored.visibleTabs == PadTab.allCases)
    }

    @Test func managedDevicesKeepCurrentAndLocalFirstWithoutMergingSameNames() throws {
        let current = UUID(), local = UUID(), mac = UUID(), other = UUID(), phone = UUID()
        let devices = try JSONDecoder().decode([CloudDevice].self, from: Data("""
        [
          {"id":"\(other)","kind":"mac","relay":{"host":"account","client":["approval"]},"displayName":"Studio","publicKeyAlgorithm":"X25519","publicKey":"a","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0},
          {"id":"\(phone)","kind":"mobile","relay":{"client":["account","approval"]},"formFactor":"phone","displayName":"iPhone","publicKeyAlgorithm":"X25519","publicKey":"b","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0},
          {"id":"\(mac)","kind":"mac","relay":{"host":"account","client":["approval"]},"displayName":"Studio","deviceIcon":"mac-studio","publicKeyAlgorithm":"X25519","publicKey":"c","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0},
          {"id":"\(local)","kind":"mobile","relay":{"client":["account","approval"]},"displayName":"iPhone","publicKeyAlgorithm":"X25519","publicKey":"d","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0},
          {"id":"\(UUID())","kind":"mac","relay":{"host":"account","client":["approval"]},"displayName":"Retired","publicKeyAlgorithm":"X25519","publicKey":"e","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0,"revokedAt":1}
        ]
        """.utf8))
        let hosts = PadWorkspaceDevice.directory(serverID: current.uuidString, name: "Studio", paired: [:], shared: [])
        let rows = PadManagedDevice.directory(hosts: hosts, registrations: devices, localID: local,
            connectedMacID: mac, pairedMacIDs: [:], iconForHost: { _ in .computer })
        try #require(rows.count == 4)
        #expect(rows.compactMap { $0.registration?.id } == [mac, local, other, phone])
        #expect(rows[0].isCurrent && rows[0].icon == .macStudio)
        #expect(rows[0].subtitle == "Cloud")
        #expect(rows[1].isLocal && rows[1].subtitle == "本机")
        #expect(rows[2].subtitle == "Cloud · " + String(other.uuidString.prefix(8)))
        #expect(rows[3].subtitle == "Cloud · " + String(phone.uuidString.prefix(8)))
        #expect(rows[3].icon == .iphone)

        let unlinked = PadManagedDevice.directory(hosts: hosts, registrations: devices, localID: local,
            connectedMacID: nil, pairedMacIDs: [:], iconForHost: { _ in .macStudio })
        try #require(unlinked.count == 5)
        #expect(unlinked[0].registration == nil && unlinked[0].subtitle == "局域网")

        let paired = PadWorkspaceDevice.directory(serverID: "", name: "", paired: [current.uuidString: "https://host.local"], shared: [])
        let linked = PadManagedDevice.directory(hosts: paired, registrations: devices, localID: local,
            connectedMacID: nil, pairedMacIDs: [current.uuidString.lowercased(): mac], iconForHost: { _ in .computer })
        try #require(linked.count == 4)
        #expect(linked[0].isLocal)
        #expect(linked[1].registration?.id == mac && linked[1].subtitle.hasPrefix("局域网 · Cloud"))
        #expect(linked[1].id == rows[0].id)
        #expect(linked[1].icon == .macStudio)
    }

    @Test func pairedHostIconsSurviveRestartOnlyForRememberedIdentities() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let hosts = PadPairedHosts(defaults: defaults)
        let host = UUID().uuidString, second = UUID().uuidString, temporary = UUID().uuidString
        hosts.updateIcon(.macMini, for: host)
        hosts.remember(id: host, address: "https://host.local")
        hosts.updateIcon(.mac, for: host)
        hosts.updateIcon(.computer, for: host)
        hosts.updateIcon(nil, for: host)
        hosts.updateIcon(.macStudio, for: temporary)
        hosts.remember(id: second, address: "https://host.local")
        hosts.updateIcon(.macBookPro, for: second.lowercased())
        let restored = PadPairedHosts(defaults: defaults)
        #expect(restored.icon(for: host.lowercased()) == .macMini)
        #expect(restored.icon(for: second) == .macBookPro)
        #expect(restored.icon(for: temporary) == nil)
    }

    @Test func projectDeviceBadgeMatchesHostIdentityAndKeepsTheFullName() {
        let connection = PadConnection(additionalHost: true)
        connection.serverID = UUID().uuidString
        connection.address = "https://example.invalid:1234"
        #expect(connection.projectTitleDevice.id == PadWorkspaceDevice.key(connection.serverID))
        #expect(connection.projectTitleDevice.icon == connection.currentHostIcon)
        #expect(!connection.projectTitleDevice.name.contains("://"))
        let host = ClientSharedHost(hostId: UUID(), name: String(repeating: "工作室的 Mac mini ", count: 4))
        let relay = PadConnection(gateway: connection, host: host)
        #expect(relay.projectTitleDevice.name == host.name)
        #expect(relay.projectTitleDevice.id == host.id.uuidString.lowercased())
    }

    @Test func managedDevicesPreserveRelayAccessAndHideAddressesInTheList() throws {
        let relay = ClientSharedHost(hostId: UUID(), name: "Ubuntu Server")
        let paired = ClientSharedHost(hostId: UUID(), name: "Laptop")
        let address = "https://host.invalid:1234"
        let hosts = PadWorkspaceDevice.directory(serverID: "gateway", name: address,
            paired: [paired.id.uuidString: "https://other.invalid"], shared: [relay, paired])
        let rows = PadManagedDevice.directory(hosts: hosts, registrations: [], localID: nil,
            connectedMacID: nil, pairedMacIDs: [:], iconForHost: { _ in .macMini })
        #expect(rows.first?.name == "Mac mini")
        #expect(rows.first?.host?.name == address)
        let viaMac = String(format: PadL10n("经 %@ 转接"), "Mac mini")
        #expect(rows.map(\.subtitle) == ["局域网", "本机", viaMac, "局域网 · 转接"])
        #expect(rows.compactMap(\.host) == hosts)
        #expect(rows.last?.name == paired.name)
        let directory = try #require(rows.first { $0.host?.route == .relay(relay) })
        let limited = directory.selectorOption(connection: PadConnection(additionalHost: true), workspace: PadWorkspace(),
                                               loading: false, issue: nil)
        #expect(limited?.state == nil)
        #expect(limited?.detail == PadL10n("转接 · 仅项目目录"))

        let onlyLocal = PadManagedDevice.directory(hosts: [], registrations: [], localID: nil,
            connectedMacID: nil, pairedMacIDs: [:], iconForHost: { _ in .computer })
        #expect(onlyLocal.count == 1)
        #expect(onlyLocal.first?.isLocal == true)
    }

    @Test func relayDeviceRowAndSelectorFollowTheTargetSubscription() throws {
        let gateway = PadConnection(additionalHost: true)
        gateway.serverID = "gateway"
        gateway.connected = true
        let primary = PadWorkspace(), remote = PadWorkspace()
        primary.realtimeConnected = true
        let host = ClientSharedHost(hostId: UUID(), name: "Linux", scope: "workspace", principalId: UUID())
        let relay = PadConnection(gateway: gateway, host: host)
        let hosts = PadWorkspaceDevice.directory(serverID: gateway.serverID, name: "Mac", paired: [:], shared: [host])
        let viaMac = String(format: PadL10n("经 %@ 转接"), "Mac")
        func snapshot() throws -> (row: PadManagedDevice, option: GlobalDeviceOption) {
            let rows = PadManagedDevice.directory(hosts: hosts, registrations: [], localID: nil,
                connectedMacID: nil, pairedMacIDs: [:],
                relayStatus: { relay.relayStatus(for: $0, via: gateway, workspace: remote) }, iconForHost: { _ in .computer })
            let row = try #require(rows.last)
            let issue = relay.remoteDeviceIssue(reconnectFailed: remote.realtimeReconnectFailed,
                                                loading: false, directoryOnly: false, failure: nil)
            let option = try #require(row.selectorOption(connection: gateway, workspace: primary, loading: false, issue: issue))
            return (row, option)
        }

        let initial = try snapshot()
        #expect(initial.row.relayStatus?.state == .connecting)
        #expect(initial.option.state == .connecting)
        #expect(initial.option.routes == [.relay])
        remote.realtimeConnected = true
        let online = try snapshot()
        #expect(online.row.relayStatus?.state == .online)
        #expect(online.row.subtitle == viaMac)
        #expect(online.option.state == .online)
        #expect(online.option.detail == PadL10n("已连接"))
        #expect(online.option.routeDetail == viaMac)

        remote.realtimeConnected = false
        remote.realtimePausedAt = Date()
        let recovering = try snapshot()
        #expect(recovering.row.relayStatus?.text == PadL10n("正在重连"))
        #expect(recovering.option.state == .connecting)
        #expect(recovering.option.issue == nil)
        remote.realtimeReconnectFailed = true
        let failed = try snapshot()
        #expect(failed.row.relayStatus?.state == .offline)
        #expect(failed.option.state == .offline)
        #expect(failed.option.issue != nil)
        #expect(failed.option.detail == failed.row.relayStatus?.text)
        #expect(failed.option.routeDetail == viaMac)
        #expect(gateway.deviceStatus(in: primary).state == .online)

        remote.realtimeReconnectFailed = false
        remote.realtimePausedAt = nil
        remote.realtimeConnected = true
        let recovered = try snapshot()
        #expect(recovered.option == online.option)
        gateway.networkAvailable = false
        let offline = try snapshot()
        #expect(offline.row.relayStatus?.state == .offline)
        #expect(offline.option.state == .offline)
    }

    @Test func pairedDeviceUsesTheRelayOnlyWhenThatRouteIsActive() throws {
        let gateway = PadConnection(additionalHost: true)
        gateway.serverID = "gateway"
        gateway.connected = true
        let host = ClientSharedHost(hostId: UUID(), name: "Laptop", scope: "workspace", principalId: UUID())
        let hosts = PadWorkspaceDevice.directory(serverID: gateway.serverID, name: "Mac",
            paired: [host.id.uuidString: "https://host.invalid"], shared: [host])
        let workspace = PadWorkspace()
        workspace.realtimeConnected = true
        func row(using connection: PadConnection?) throws -> PadManagedDevice {
            let rows = PadManagedDevice.directory(hosts: hosts, registrations: [], localID: nil,
                connectedMacID: nil, pairedMacIDs: [:],
                relayStatus: { connection?.relayStatus(for: $0, via: gateway, workspace: workspace) },
                iconForHost: { _ in .computer })
            return try #require(rows.last)
        }
        let inactive = try row(using: nil)
        let direct = try row(using: PadConnection(additionalHost: true))
        #expect(inactive.relayStatus == nil)
        let unselected = inactive.selectorOption(connection: gateway, workspace: workspace, loading: false, issue: nil)
        #expect(unselected?.state == nil)
        #expect(unselected?.detail == PadL10n("已配对 · 可转接"))
        #expect(unselected?.routeDetail == nil)
        #expect(direct.relayStatus == nil)
        #expect(direct.subtitle == "局域网 · 转接")
        let relayed = try row(using: PadConnection(gateway: gateway, host: host))
        #expect(relayed.id == direct.id)
        #expect(relayed.relayStatus?.state == .online)
        #expect(relayed.subtitle == String(format: PadL10n("经 %@ 转接"), "Mac"))
        let selected = relayed.selectorOption(connection: gateway, workspace: workspace, loading: false, issue: nil)
        #expect(selected?.routeDetail == relayed.subtitle)
    }

    @Test func relayStatusCannotOutliveItsGrantOrGateway() {
        let gateway = PadConnection(additionalHost: true)
        gateway.serverID = "gateway"
        gateway.connected = true
        let workspace = PadWorkspace()
        workspace.realtimeConnected = true
        let host = ClientSharedHost(hostId: UUID(), name: "Linux", scope: "workspace", principalId: UUID())
        let relay = PadConnection(gateway: gateway, host: host)
        func device(_ grant: ClientSharedHost) -> PadWorkspaceDevice {
            PadWorkspaceDevice(id: grant.id.uuidString.lowercased(), name: grant.name, route: .relay(grant))
        }
        let limited = ClientSharedHost(hostId: host.id, name: host.name)
        let directory = PadConnection(gateway: gateway, host: limited)
        #expect(directory.relayStatus(for: device(limited), via: gateway, workspace: workspace) == nil)
        let changed = ClientSharedHost(hostId: host.id, name: host.name, scope: "workspace", principalId: UUID())
        #expect(relay.relayStatus(for: device(changed), via: gateway, workspace: workspace) == nil)
        relay.recoveryBlockedMessage = "Authorization expired"
        let blocked = relay.relayStatus(for: device(host), via: gateway, workspace: workspace)
        #expect(blocked?.state == .offline)
        #expect(blocked?.text == PadL10n("授权已失效"))
        gateway.serverID = "another"
        #expect(relay.relayStatus(for: device(host), via: gateway, workspace: workspace) == nil)
    }

    @Test func phoneDirectoryDeduplicatesByServerAndRetainsOnlyAuthorizedPaths() throws {
        let current = UUID(), paired = UUID(), relay = UUID(), readOnly = UUID()
        let fallback = ClientSharedHost(hostId: paired, name: "Same", scope: "workspace", principalId: UUID())
        let shared = ClientSharedHost(hostId: relay, name: "Same", scope: "workspace", principalId: UUID())
        let limited = ClientSharedHost(hostId: readOnly, name: "Directory")
        let devices = PadWorkspaceDevice.directory(serverID: current.uuidString, name: "Current",
            paired: [current.uuidString.lowercased(): "LAN", paired.uuidString: "Direct"],
            shared: [ClientSharedHost(hostId: current, name: "Alias"), fallback, shared, shared, limited])
        #expect(devices.count == 4)
        #expect(devices.first?.id == current.uuidString.lowercased())
        #expect(devices.first?.route == .current)
        let direct = try #require(devices.first { $0.id == paired.uuidString.lowercased() })
        #expect(direct.route == .paired(serverID: paired.uuidString, fallback: fallback))
        let gateway = PadConnection(additionalHost: true)
        #expect(PadConnection(gateway: gateway, host: shared).canOperate)
        #expect(!PadConnection(gateway: gateway, host: limited).canOperate)
        #expect(devices.filter(\.canOpenSessions).count == 3)
        #expect(devices.first { $0.id == readOnly.uuidString.lowercased() }?.canOpenSessions == false)
        let activeKey = direct.sessionPageKey(gateway: "a", archived: false)
        #expect(activeKey != direct.sessionPageKey(gateway: "a", archived: true))
        #expect(activeKey != direct.sessionPageKey(gateway: "b", archived: false))
        let nextGrant = ClientSharedHost(hostId: paired, name: "Same", scope: "workspace", principalId: UUID())
        let updated = PadWorkspaceDevice(id: direct.id, name: direct.name,
                                         route: .paired(serverID: paired.uuidString, fallback: nextGrant))
        #expect(activeKey != updated.sessionPageKey(gateway: "a", archived: false))
    }

    @Test func phoneSelectionSurvivesTabsAndPartialDiscoveryUntilItsGatewayConfirmsRemoval() throws {
        let suite = "phone-scope-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let scope = PadWorkspaceDeviceScope(defaults: defaults)
        let available: Set<String> = ["primary", "paired", "relay"]
        scope.select(["relay", "paired"], available: available, gateway: "gateway")
        PadTabPreferences(defaults: defaults).setEnabled(.worktrees, false)
        let restored = PadWorkspaceDeviceScope(defaults: defaults)
        #expect(restored.selection.ids == ["paired", "relay"])
        let root = PadConnection(deviceScope: restored)
        root.serverID = "primary"
        #expect(!root.showsCurrentDevice)
        #expect(root.includesDevice("paired"))
        #expect(root.includesDevice("relay"))
        #expect(!root.workspaceDevices.isEmpty)
        #expect(!root.visibleWorkspaceDevices.contains { $0.route == .current })
        #expect(root.deviceScope?.selection.ids == ["paired", "relay"])
        restored.reconcile(available: ["primary"], gateway: "different")
        #expect(restored.selection.ids == ["paired", "relay"])
        restored.reconcile(available: ["primary"], gateway: "gateway")
        #expect(!root.showsCurrentDevice)
        #expect(restored.selection.ids == ["paired", "relay"])
        restored.reconcile(available: ["primary", "paired"], gateway: "gateway")
        #expect(restored.selection.ids == ["paired"])
        restored.remove("paired", available: ["paired", "primary"], gateway: "gateway")
        #expect(!root.showsCurrentDevice)
        restored.remove("paired", available: ["primary"], gateway: "gateway")
        #expect(root.showsCurrentDevice)
        #expect(PadWorkspaceDeviceScope(defaults: defaults).selection.ids == nil)
    }

    @Test func scopeNeverRebindsAnOpenSessionOrChangesAnotherDevice() throws {
        let suite = "phone-isolation-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let scope = PadWorkspaceDeviceScope(defaults: defaults)
        let phone = PadConnection(deviceScope: scope)
        phone.serverID = "primary"
        let workspace = PadWorkspace(defaults: defaults)
        try workspace.installCommandSession("session", logicalID: "logical")
        workspace.drafts["session"] = "unsent"
        let oldScope = phone.automationNotificationScope
        let generation = phone.deliveryTransportGeneration
        scope.select(["secondary"], available: ["primary", "secondary"], gateway: oldScope)
        #expect(!phone.showsCurrentDevice)
        #expect(workspace.selection == "session")
        #expect(workspace.drafts["session"] == "unsent")
        #expect(workspace.sessionsByID["session"]?.logicalSessionId == "logical")
        #expect(phone.automationNotificationScope == oldScope)
        #expect(phone.deliveryTransportGeneration == generation)
        let tablet = PadConnection()
        tablet.serverID = "primary"
        let secondary = PadConnection(additionalHost: true, deviceScope: scope)
        #expect(tablet.showsCurrentDevice)
        #expect(secondary.deviceScope == nil)
        #expect(secondary.showsCurrentDevice)
        #expect(secondary.pairedControls() === secondary.pairedControls())
        #expect(secondary.pairedControls() !== PadConnection(additionalHost: true).pairedControls())
        #expect(PadControlSelection(kind: .automations, id: "same") !=
                PadControlSelection(kind: .automations, id: "same", hostID: "secondary"))
        scope.select([], available: ["primary", "secondary"], gateway: oldScope)
        #expect(scope.selection.ids == nil)
    }

    @Test func phoneHostSearchSeparatesActiveAndArchivedSessions() throws {
        let items = try JSONDecoder().decode([ClientSession].self, from: Data("""
        [
          {"id":"chat","title":"Meeting","executionStatus":"idle","updatedAt":"now"},
          {"id":"task","title":"Project meeting","projectId":"p","workerSessionId":"t","sessionKind":"worker","executionStatus":"idle","updatedAt":"now"},
          {"id":"old","title":"Old meeting","projectId":"p","workerSessionId":"a","sessionKind":"worker","archived":true,"executionStatus":"idle","updatedAt":"now"},
          {"id":"other","title":"Budget","executionStatus":"idle","updatedAt":"now"}
        ]
        """.utf8))
        let active = PadOutlineSort.standard.phoneHostSessions(items, archived: false, query: " MEETING ")
        #expect(active.map(\.id) == ["chat", "task"])
        let archived = PadOutlineSort.standard.phoneHostSessions(items, archived: true, query: "")
        #expect(archived.map(\.id) == ["old"])
    }

    @Test func liveRelayUsesTheTargetsDirectoryAndStreamWhileOfflineBrowsingStaysReadOnly() async throws {
        let id = UUID(), principal = UUID(), reader = UUID()
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            let payload: Data
            if url.path == "/client/v1/hosts" {
                payload = Data("""
                {"schemaVersion":1,"hosts":[{"hostId":"\(id)","name":"Studio","scope":"workspace","principalId":"\(principal)"},{"hostId":"\(reader)","name":"Browse"}]}
                """.utf8)
            } else {
                #expect(url.path == "/client/v1/hosts/\(id.uuidString.lowercased())/api/client/v1/settings/project-directories")
                #expect(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == principal.uuidString.lowercased())
                payload = Data(#"{"schemaVersion":1,"roots":["/projects"]}"#.utf8)
            }
            return (payload, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw URLError(.cancelled) })
        let gateway = PadConnection(additionalHost: true, transportOverride: transport)
        gateway.serverID = "gateway"
        gateway.connected = true
        let discovery = Task { await gateway.observeSharedHosts() }
        defer { discovery.cancel() }
        for _ in 0..<100 where gateway.discoveringSharedHosts { try await Task.sleep(for: .milliseconds(5)) }
        let host = try #require(gateway.sharedHosts.first { $0.id == id })
        let limited = try #require(gateway.sharedHosts.first { $0.id == reader })
        let relay = PadConnection(gateway: gateway, host: host)
        gateway.streamInterrupted = true
        #expect(!gateway.canWriteWorkspace)
        #expect(relay.canWriteWorkspace)
        let direct = try await gateway.directoryTransport(to: host)
        let routed = try await relay.transport()
        #expect(direct.sharesWorkspaceConnection(with: routed))
        let api = ClientSessionAPI(transport: direct)
        #expect(try await api.projectDirectoryRoots() == ["/projects"])
        #expect(try await api.saveProjectDirectoryRoots(["/projects"]) == ["/projects"])
        let readOnly = try await gateway.directoryTransport(to: limited)
        await #expect(throws: ClientConnectionError.outsideEndpoint) {
            _ = try await ClientSessionAPI(transport: readOnly).saveProjectDirectoryRoots(["/projects"])
        }
        relay.streamInterrupted = true
        #expect(!relay.canWriteWorkspace)
        relay.streamInterrupted = false
        gateway.connected = false
        #expect(!relay.canWriteWorkspace)
        await #expect(throws: ClientConnectionError.invalidCredential) { _ = try await relay.transport() }
    }

    @Test func phoneArchiveUsesTheSelectedTransportAndRejectsCrossDeviceCursors() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/sessions")
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            #expect(query.contains(URLQueryItem(name: "archived", value: "true")))
            let payload = Data(#"{"schemaVersion":1,"items":[{"id":"old","title":"Archived","archived":true,"executionStatus":"idle","updatedAt":"now"}],"hasMore":true,"nextCursor":"page2"}"#.utf8)
            return (payload, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw URLError(.cancelled) })
        let root = PadConnection(transportOverride: transport)
        root.serverID = "primary"
        root.connected = true
        let device = PadWorkspaceDevice(id: "primary", name: "Primary", route: .current)
        let (source, page) = try await root.sessionPage(for: device, source: nil, cursor: nil, archived: true)
        #expect(source === root)
        #expect(page.items.map(\.id) == ["old"])
        let other = PadWorkspaceDevice(id: "secondary", name: "Secondary",
                                       route: .paired(serverID: "secondary", fallback: nil))
        await #expect(throws: ClientConnectionError.invalidResponse) {
            _ = try await root.sessionPage(for: other, source: source, cursor: page.nextCursor, archived: true)
        }
        let directory = ClientSharedHost(hostId: UUID(), name: "Directory only")
        let limited = PadWorkspaceDevice(id: directory.id.uuidString.lowercased(), name: directory.name,
                                         route: .relay(directory))
        await #expect(throws: ClientConnectionError.invalidCredential) {
            _ = try await root.sessionPage(for: limited, source: nil, cursor: nil, archived: false)
        }
    }

    @Test func navigationOverlapIsBoundedByActualWindowSafeArea() {
        #expect(PadPhoneNavigationLayout.bottomOverlap(safeArea: 34) == 16)
        #expect(PadPhoneNavigationLayout.bottomOverlap(safeArea: 21) == 3)
        #expect(PadPhoneNavigationLayout.bottomOverlap(safeArea: 0) == 0)
        #expect(PadPhoneNavigationLayout.bottomOverlap(safeArea: 12) == 0)
        #expect(PadPhoneNavigationLayout.bottomOverlap(safeArea: 100) == 16)
        #expect(PadPhoneNavigationLayout.bottomOverlap(safeArea: .nan) == 0)
    }

    @Test func conversationNavigationGestureOwnsOuterEdgeGutters() throws {
        let source = try String(contentsOf: URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/CorptieMobileApp.swift"), encoding: .utf8)
        #expect(source.contains(".modifier(CompactPageSwipe(onBack: onBack, onOpenDetail: onBack == nil ? nil : onOpenDetail,"))
        #expect(source.contains("if inspectorButton { showingInspector = true }"))
        #expect(source.contains("PadNativeTimeline(ids:"))
    }

    @Test func compactWorkspaceUsesSystemBackgroundAndOneHeaderLine() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources")
        let app = try String(contentsOf: sources.appendingPathComponent("CorptieMobileApp.swift"), encoding: .utf8)
        let compact = app.components(separatedBy: "private func compactWorkspace(")[1]
            .components(separatedBy: "private func select(_ source: PadOutlineDevice,")[0]
        #expect(compact.components(separatedBy: ".padWorkspaceNavigationBackground()").count - 1 == 3)
        let root = compact.components(separatedBy: ".navigationDestination(")[0]
        #expect(root.contains(".safeAreaInset(edge: .bottom, spacing: 0)"))
        #expect(root.contains("bottomInset(safeArea: bottomSafeArea)"))
        #expect(!app.contains("PadWorkspaceDeviceButton("))
        #expect(!app.contains("正在恢复上次连接…"))
        #expect(compact.contains(".navigationTransition(conversationTransition)"))
        #expect(app.contains("AnyNavigationTransition(.crossFade)"))
        #expect(!app.contains("LocalWallpaperCanvas("))
        let shell = try String(contentsOf: sources.appendingPathComponent("PadAppShell.swift"), encoding: .utf8)
        #expect(!shell.contains("compactWorkspaceIsRoot"))
        #expect(!shell.contains("additionalSafeAreaInsets.bottom"))
        #expect(!shell.contains("LocalWallpaperCanvas("))
        #expect(!shell.contains("LocalWallpaperSettingsView("))
        #expect(shell.contains("PadAppearanceSettings()"))
        #expect(!app.contains("conversationStatusRow"))
        let header = app.components(separatedBy: "private var conversationHeader: some View")[1]
            .components(separatedBy: "private var canStopCurrentSession:")[0]
        #expect(header.contains("PadThreadMetaView(executionStatus:"))
        #expect(header.contains(".lineLimit(1)"))
        #expect(header.contains("UIPasteboard.general.string = title"))
        let helper = try String(contentsOf: sources.appendingPathComponent("PadGlassSurface.swift"), encoding: .utf8)
        #expect(helper.contains("containerBackground(.clear, for: .navigation)"))
        #expect(!helper.contains("PadLegacyNavigationBackground"))
        #expect(!helper.contains("#available(iOS"))
        #expect(!helper.contains(".appearance()"))
        #expect(!helper.contains("LocalWallpaperCanvas("))
    }

    @Test func emptyComposerIgnoresStaleExpandedMeasurements() {
        #expect(PadComposerHeightPolicy.height(text: "", measured: 96, isPhone: true) == 36)
        #expect(PadComposerHeightPolicy.height(text: "", measured: 96, isPhone: false) == 30)
        #expect(PadComposerHeightPolicy.height(text: "new draft", measured: 60, isPhone: true) == 60)
        #expect(PadComposerHeightPolicy.height(text: "a\nb\nc", measured: 140, isPhone: false) == 96)
    }

    @Test func gesturesAndComposerHeightUseIndependentLifecycleUpdates() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources")
        let app = try String(contentsOf: sources.appendingPathComponent("CorptieMobileApp.swift"), encoding: .utf8)
        let gesture = app.components(separatedBy: "private struct CompactConversationPan:")[1]
            .components(separatedBy: "private struct CompactBackSwipe:")[0]
        #expect(!gesture.contains("TimelineScrollViewResolver"))
        #expect(!gesture.contains("resolutionAttempts"))
        #expect(gesture.contains("override func layoutSubviews()"))
        #expect(gesture.contains("override func didMoveToWindow()"))
        #expect(gesture.contains("coordinator.detach()"))
        #expect(gesture.contains("region.bounds.contains(touch.location(in: region))"))
        #expect(gesture.contains("text.isEditable || text.selectedRange.length > 0"))
        #expect(gesture.contains("UIScreenEdgePanGestureRecognizer"))
        #expect(gesture.contains("leftEdge.require(toFail: native)"))
        #expect(gesture.contains("navigation.interactiveContentPopGestureRecognizer"))
        #expect(gesture.contains("pan.require(toFail: content)"))
        #expect(gesture.contains("value.require(toFail: leftEdge)"))
        #expect(gesture.contains("value.require(toFail: rightEdge)"))
        #expect(gesture.contains("recognizer === leftEdge || recognizer === rightEdge"))
        #expect(gesture.contains("value.cancelsTouchesInView = true"))
        #expect(!app.contains("suppressOutlineTapUntil"))
        #expect(!app.contains("outlineDragActive"))
        #expect(!gesture.contains("onAttachmentChange?(scroll)"))
        let detailStart = try #require(app.range(of: "case .detail(let key, let id):"))
        let detailEnd = try #require(app[detailStart.upperBound...].range(of: ".padWorkspaceNavigationBackground()"))
        let route = String(app[detailStart.upperBound..<detailEnd.lowerBound])
        #expect(route.contains("workbench.devices.first(where: { $0.id == key })"))
        #expect(route.contains("inspector(source, id)"))
        #expect(route.contains("CompactBackSwipe(enabled: navigationGesturesEnabled && compactPath.last == page)"))
        #expect(route.contains("if compactPath.last == page { compactPath.removeLast() }"))
        let detailSwipe = app.components(separatedBy: "private struct CompactBackSwipe:")[1]
            .components(separatedBy: "/// Edge-only separation")[0]
        #expect(detailSwipe.contains("CompactPageSwipe(onBack: onBack, onOpenDetail: nil,"))
        #expect(!detailSwipe.contains("DragGesture"))
        let editor = try String(contentsOf: sources.appendingPathComponent("PadComposerTextView.swift"), encoding: .utf8)
        #expect(editor.contains("guard !heightReportScheduled"))
        #expect(editor.contains("DispatchQueue.main.async { [weak self]"))
        #expect(editor.contains("self.deliverHeight()"))
        let composer = try String(contentsOf: sources.appendingPathComponent("PadComposer.swift"), encoding: .utf8)
        #expect(composer.contains("PadComposerHeightPolicy.height("))
    }

    @Test func edgeNavigationRequiresInwardHorizontalIntentButLessTravel() {
        #expect(PadConversationSwipePolicy.destination(horizontal: 40, vertical: 5, edge: .left) == .taskList)
        #expect(PadConversationSwipePolicy.destination(horizontal: -40, vertical: 5, edge: .right) == .detail)
        #expect(PadConversationSwipePolicy.destination(horizontal: -100, vertical: 0, edge: .left) == nil)
        #expect(PadConversationSwipePolicy.destination(horizontal: 100, vertical: 0, edge: .right) == nil)
        #expect(PadConversationSwipePolicy.destination(horizontal: 32, vertical: 0, edge: .left) == nil)
        #expect(PadConversationSwipePolicy.destination(horizontal: 40, vertical: 40, edge: .left) == nil)
        #expect(PadConversationSwipePolicy.destination(horizontal: .nan, vertical: 0, edge: .left) == nil)
        #expect(PadConversationSwipePolicy.destination(horizontal: 40, vertical: 0) == nil)
    }

    @Test func timelineWidthReservesBothMarginsBeforeAnyMessageAppears() {
        #expect(PadTimelineLayoutMetrics.laneWidth(viewportWidth: 393) == 361)
        #expect(PadTimelineLayoutMetrics.laneWidth(viewportWidth: 393.75) == 361)
        #expect(PadTimelineLayoutMetrics.laneWidth(viewportWidth: 768) == 736)
        #expect(PadTimelineLayoutMetrics.laneWidth(viewportWidth: 0) == 0)
        #expect(PadTimelineLayoutMetrics.laneWidth(viewportWidth: 20) == 0)
        #expect(PadTimelineLayoutMetrics.laneWidth(viewportWidth: .nan) == 0)
        #expect(PadTimelineLayoutMetrics.laneWidth(viewportWidth: .infinity) == 0)
    }

    @Test func timelineMarginsStayOutsideTheScrollingCoordinateSystem() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources")
        let native = try String(contentsOf: sources.appendingPathComponent("PadNativeTimeline.swift"), encoding: .utf8)
        #expect(native.contains("left: PadTimelineLayoutMetrics.horizontalMargin"))
        #expect(native.contains("right: PadTimelineLayoutMetrics.horizontalMargin"))
        #expect(native.contains("collection.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin"))
        #expect(native.contains("CGPoint(x: 0, y: target)"))
    }

    @Test func scrollViewportAndLaneShareOneWidthAcrossKeyboardHeights() {
        for width in [CGFloat(320), 393, 393.75, 430, 768] {
            let viewportWidth = max(0, width - 2 * PadTimelineLayoutMetrics.horizontalMargin)
            #expect(PadTimelineLayoutMetrics.scrollContentWidth(viewportWidth: viewportWidth)
                == PadTimelineLayoutMetrics.laneWidth(viewportWidth: width))
        }
        #expect(PadTimelineLayoutMetrics.scrollContentWidth(viewportWidth: .nan) == 0)
        #expect(PadTimelineLayoutMetrics.scrollContentWidth(viewportWidth: -1) == 0)
    }

    @Test func layoutPlacementIsBoundedButNewLayoutAndExplicitIntentRearmIt() {
        var gate = PadTimelinePlacementGate()
        let key = PadTimelinePlacementKey(width: 393, height: 800, topInset: 100,
            bottomInset: 120, tailRevision: 1, tailHeight: 60, keyboardRevision: 0)
        #expect(gate.admit(key) == true)
        #expect(gate.admit(key) == true)
        #expect(gate.admit(key) == false)
        let resized = PadTimelinePlacementKey(width: 393, height: 500, topInset: 100,
            bottomInset: 120, tailRevision: 1, tailHeight: 60, keyboardRevision: 1)
        #expect(gate.admit(resized) == true)
        gate.reset()
        #expect(gate.admit(resized) == true)
    }
    @Test func initialPlacementRequiresVisibleTailAsWellAsEstimatedBottom() {
        #expect(!PadTimelineJumpPolicy.placementConfirmed(tailVisible: false, nearBottom: true))
        #expect(!PadTimelineJumpPolicy.placementConfirmed(tailVisible: true, nearBottom: false))
        #expect(PadTimelineJumpPolicy.placementConfirmed(tailVisible: true, nearBottom: true))
        #expect(!PadTimelineJumpPolicy.placementConfirmed(lastEntryID: "last",
            visibleEntryIDs: ["latest"], nearBottom: true))
        #expect(!PadTimelineJumpPolicy.placementConfirmed(lastEntryID: nil,
            visibleEntryIDs: ["last"], nearBottom: true))
        #expect(PadTimelineJumpPolicy.placementConfirmed(lastEntryID: "last",
            visibleEntryIDs: ["last"], nearBottom: true))
    }

    @Test func lazyTimelineHasStableRowsAndNativeScrollingWithoutBlindCompletion() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources")
        let source = try String(contentsOf: sources.appendingPathComponent("CorptieMobileApp.swift"), encoding: .utf8)
        let native = try String(contentsOf: sources.appendingPathComponent("PadNativeTimeline.swift"), encoding: .utf8)
        #expect(source.contains(".id(entry.id)"))
        #expect(!source.contains("timelinePosition.scrollTo"))
        #expect(!source.contains("TimelineScrollViewResolver"))
        #expect(!source.contains("private func scheduleLatestPlacement"))
        #expect(native.contains("ChatLayoutDiffableDataSource"))
        #expect(native.contains("snapshot.reconfigureItems"))
        #expect(native.contains("self.versions = nextVersions"))
        #expect(native.contains("collection.afterLayout"))
        // The resize preview may throttle its own rendering. Scroll completion must
        // still wait for layout, never for an elapsed duration.
        var scrolling = native
        if let start = native.range(of: "private func schedulePreview()"),
           let end = native.range(of: "\n    }", range: start.upperBound..<native.endIndex) {
            let preview = native[start.lowerBound..<end.upperBound]
            #expect(!preview.replacingOccurrences(of: "Task.sleep(until: deadline, clock: .continuous)", with: "")
                .contains("Task.sleep"))
            scrolling.removeSubrange(start.lowerBound..<end.upperBound)
        }
        #expect(!scrolling.contains("Task.sleep"))
        #expect(!native.contains("ScrollViewProxy"))
    }
    @Test func conversationSwipeNavigatesFromAnyStartPositionButNotVerticalOrOwnedContent() {
        #expect(PadConversationSwipePolicy.destination(horizontal: 100, vertical: 8) == .taskList)
        #expect(PadConversationSwipePolicy.destination(horizontal: -100, vertical: 8) == .detail)
        #expect(PadConversationSwipePolicy.destination(horizontal: -30, vertical: 0) == nil)
        #expect(PadConversationSwipePolicy.destination(horizontal: -90, vertical: 90) == nil)
        #expect(PadConversationSwipePolicy.destination(horizontal: 0, vertical: 160) == nil)
        #expect(PadConversationSwipePolicy.destination(horizontal: -100, vertical: 0, contentOwnsGesture: true) == nil)
        #expect(!PadConversationSwipePolicy.isHorizontal(x: 10, y: 100))
        #expect(!PadConversationSwipePolicy.isHorizontal(x: .nan, y: 0))
    }
    @Test func projectReturnSwipeRequiresAnIntentionalLeftwardMovement() {
        #expect(PadProjectReturnSwipePolicy.opensPreviousTask(horizontal: -90, vertical: 8))
        #expect(!PadProjectReturnSwipePolicy.opensPreviousTask(horizontal: 90, vertical: 8))
        #expect(!PadProjectReturnSwipePolicy.opensPreviousTask(horizontal: -20, vertical: 0))
        #expect(!PadProjectReturnSwipePolicy.opensPreviousTask(horizontal: -90, vertical: 90))
        #expect(!PadProjectReturnSwipePolicy.opensPreviousTask(horizontal: 2, vertical: 160))
    }

    @Test func sessionSortIgnoresToolUpdatesAndKeepsDefaultOrderSelectable() throws {
        let workspace = PadWorkspace()
        let sessions = try JSONDecoder().decode([ClientSession].self, from: Data("""
        [
          {"id":"tool","title":"A","executionStatus":"running","sortAt":"2026-11-19T12:00:00Z","updatedAt":"2026-11-23T12:00:00Z"},
          {"id":"older","title":"C","executionStatus":"idle","updatedAt":"2026-11-23T11:59:00Z","lastMessageAt":"2026-11-21T11:00:00Z","sortAt":"2026-11-21T11:00:00Z"},
          {"id":"newer","title":"B","executionStatus":"idle","updatedAt":"2026-11-22T12:00:00Z","lastMessageAt":"2026-11-22T12:00:00Z","sortAt":"2026-11-22T12:00:00Z"}
        ]
        """.utf8))
        workspace.sessions = sessions
        workspace.rebuildGroups()
        #expect(workspace.orderedSessions(sessions, sort: .standard) == sessions)
        #expect(workspace.orderedSessions(sessions, sort: .name).map(\.id) == ["tool", "newer", "older"])
        #expect(workspace.orderedSessions(sessions, sort: .updated).map(\.id) == ["newer", "older", "tool"])
        workspace.recordFormalMessageActivity(sessionID: "older", timestamp: "2026-11-23T11:55:00Z")
        #expect(workspace.orderedSessions(sessions, sort: .updated).first?.id == "older")
        #expect(workspace.phoneMessageTime(sessions[0]).isEmpty)
    }
    @Test func previousMobileTaskTracksLastOpenedTaskAndItsCurrentBinding() throws {
        let connection = PadConnection()
        connection.serverID = "server"
        let workspace = PadWorkspace()
        func task(_ id: String, _ sessionID: String) throws -> ClientWorkerSession {
            let data = try JSONSerialization.data(withJSONObject: ["id": id, "title": id,
                "projectId": "project", "lifecycleState": "active", "executionStatus": "idle",
                "currentSessionId": sessionID, "logicalSessionId": "logical:\(id)", "updatedAt": "now"])
            return try JSONDecoder().decode(ClientWorkerSession.self, from: data)
        }
        workspace.tasks = [try task("first", "session:first"), try task("second", "session:second")]
        workspace.sessions = try ["first", "second"].map { (id: String) in
            try padBoundSession("session:\(id)", logicalID: "logical:\(id)", workerSessionID: id, projectID: "project")
        }
        workspace.rebuildGroups()
        #expect(workspace.sessionIDByWorkerSessionID["first"] == "session:first")
        #expect(workspace.logicalSessionAliases["logical:second"] == "session:second")
        #expect(workspace.previousMobileTaskSession(connection) == nil)
        workspace.rememberOpenedMobileTask(connection, sessionID: "session:first")
        #expect(workspace.lastOpenedMobileWorkerSessionID == "first")
        #expect(workspace.previousMobileTaskSession(connection) == "session:first")
        workspace.rememberOpenedMobileTask(connection, sessionID: "discussion")
        #expect(workspace.previousMobileTaskSession(connection) == "session:first")
        workspace.rememberOpenedMobileTask(connection, sessionID: "session:second")
        #expect(workspace.previousMobileTaskSession(connection) == "session:second")
        workspace.tasks[1] = try task("second", "session:rebound")
        workspace.sessions[1] = try padBoundSession("session:rebound", logicalID: "logical:second",
                                                   workerSessionID: "second", projectID: "project", routingVersion: 2)
        workspace.rebuildGroups()
        #expect(workspace.previousMobileTaskSession(connection) == "session:rebound")
        workspace.sessions.removeLast()
        workspace.rebuildGroups()
        #expect(workspace.previousMobileTaskSession(connection) == nil)
        connection.serverID = "other"
        #expect(workspace.previousMobileTaskSession(connection) == nil)
        connection.serverID = "server"
        workspace.tasks.removeLast()
        #expect(workspace.previousMobileTaskSession(connection) == nil)
    }
    @Test func savedPairingDoesNotMakeInterruptedTransportLookConnected() {
        #expect(PadServerConnectionStatus.resolve(hasPairing: true,
            realtimeConnected: false, reconnectFailed: false) == .connecting)
        #expect(PadServerConnectionStatus.resolve(hasPairing: true,
            realtimeConnected: false, hasInterrupted: true) == .streamInterrupted)
        #expect(PadServerConnectionStatus.resolve(hasPairing: true,
            realtimeConnected: false, reconnectFailed: true) == .streamInterrupted)
        #expect(PadServerConnectionStatus.resolve(hasPairing: true,
            realtimeConnected: true, reconnectFailed: true) == .connected)
        #expect(PadServerConnectionStatus.resolve(hasPairing: false,
            realtimeConnected: true, reconnectFailed: false) == .disconnected)
        #expect(PadServerConnectionStatus.disconnected.title == "现在已经断开连接")
        #expect(PadServerConnectionStatus.streamInterrupted.title == "实时消息暂时中断，正在重连")
    }

    @Test func foregroundRecoveryClearsBackgroundFailureAndInvalidatesOldStream() {
        let workspace = PadWorkspace()
        let oldGeneration = UUID()
        workspace.realtimeGeneration = oldGeneration
        workspace.realtimeReconnectFailed = true
        workspace.realtimePausedAt = Date()
        workspace.prepareForegroundRealtime()
        #expect(!workspace.realtimeReconnectFailed)
        #expect(!workspace.realtimeConnected)
        #expect(workspace.realtimePausedAt == nil)
        #expect(workspace.realtimeGeneration != oldGeneration)
    }

    @Test func latestJumpRequiresBothRealizedTailAndPhysicalBottom() {
        #expect(!PadTimelineJumpPolicy.isAtLatest(tailMinY: nil, viewportHeight: 600, distanceToBottom: 0))
        #expect(!PadTimelineJumpPolicy.isAtLatest(tailMinY: 900, viewportHeight: 600, distanceToBottom: 0))
        #expect(!PadTimelineJumpPolicy.isAtLatest(tailMinY: 580, viewportHeight: 600, distanceToBottom: 300))
        #expect(!PadTimelineJumpPolicy.isAtLatest(tailMinY: 0, viewportHeight: 0, distanceToBottom: 0))
        #expect(PadTimelineJumpPolicy.isAtLatest(tailMinY: 580, viewportHeight: 600, distanceToBottom: 12))
        #expect(PadTimelineJumpPolicy.isAtLatest(tailMinY: 100, viewportHeight: 600, distanceToBottom: 0))
    }

    @Test func nativeJumpCompletionDoesNotWaitForStaleLazyMeasurements() {
        #expect(PadTimelineJumpPolicy.correctionCompleted(nativeNearBottom: true,
            tailMinY: nil, viewportHeight: 0, distanceToBottom: 300))
        #expect(!PadTimelineJumpPolicy.correctionCompleted(nativeNearBottom: false,
            tailMinY: 580, viewportHeight: 600, distanceToBottom: 0))
        #expect(PadTimelineJumpPolicy.correctionCompleted(nativeNearBottom: nil,
            tailMinY: 580, viewportHeight: 600, distanceToBottom: 0))
    }

    @Test func explicitJumpHidesButtonIndependentlyOfCompletionMeasurements() {
        var viewport = ConversationViewportState(followsLatest: false, hasNewMessagesBelow: true)
        viewport.jumpToLatest()
        #expect(!viewport.showsJumpToLatest)
        #expect(!viewport.hasNewMessagesBelow)
        // Missing geometry means correction is still pending, not that the
        // user has returned to reading history.
        #expect(!PadTimelineJumpPolicy.correctionCompleted(nativeNearBottom: nil,
            tailMinY: nil, viewportHeight: 600, distanceToBottom: 0))
        #expect(!viewport.showsJumpToLatest)
        let followsTailUpdate = viewport.timelineTailDidChange()
        #expect(followsTailUpdate)
        #expect(!viewport.showsJumpToLatest)
        viewport.updateFromUserViewport(isNearBottom: false)
        #expect(viewport.showsJumpToLatest)
    }

    @Test func workbenchChoosesStackTwoOrThreeColumnsUsingFullWindowWidth() {
        typealias Layout = PadWorkspaceLayoutPolicy
        #expect(Layout.columns(isRegularWidth: false, width: 1_200) == nil)
        #expect(Layout.columns(isRegularWidth: true, width: 734) == nil)
        #expect(Layout.columns(isRegularWidth: true, width: 735) == Layout.Columns(maximumListWidth: 294, showsDetails: false))
        #expect(Layout.columns(isRegularWidth: true, width: 985) == Layout.Columns(maximumListWidth: 544, showsDetails: false))
        #expect(Layout.columns(isRegularWidth: true, width: 986) == Layout.Columns(maximumListWidth: 294, showsDetails: true))
        #expect(Layout.columns(isRegularWidth: true, width: 1_060) == Layout.Columns(maximumListWidth: 368, showsDetails: true))
    }

    @Test func workbenchReturnsTheFormerRailWidthToTheListInBothOrientations() throws {
        for (window, previousList, details) in [(744, 247, false), (768, 271, false), (820, 312, false),
                                                (1_024, 276, true), (1_194, 312, true), (1_366, 312, true)] {
            let columns = try #require(PadWorkspaceLayoutPolicy.columns(isRegularWidth: true, width: CGFloat(window)))
            #expect(columns.listWidth(for: PadWorkspaceLayoutPolicy.preferredOutlineWidth) == CGFloat(previousList + 56))
            #expect(columns.showsDetails == details)
        }
    }

    @Test func workbenchKeepsConversationReadableWithoutChangingDeviceScope() throws {
        for width in [CGFloat(735), 744, 768, 809, 820, 985, 986, 1_024, 1_060, 1_194] {
            let columns = try #require(PadWorkspaceLayoutPolicy.columns(isRegularWidth: true, width: width))
            let other = columns.showsDetails ? PadWorkspaceLayoutPolicy.detailsWidth + 2 : 1
            #expect(width - columns.listWidth(for: 2_000) - other == PadWorkspaceLayoutPolicy.minimumConversationWidth)
            #expect(columns.listWidth(for: 0) == 294)
            #expect((294...368).contains(columns.listWidth(for: PadWorkspaceLayoutPolicy.preferredOutlineWidth)))
        }
    }

    @Test func workbenchResizeUsesTotalTranslationAndOnlySavesOnRelease() throws {
        let suite = "corptie-ipad-divider-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let width = PadWorkspaceColumnWidth(defaults: defaults)
        let wide = try #require(PadWorkspaceLayoutPolicy.columns(isRegularWidth: true, width: 1_194))
        let narrow = try #require(PadWorkspaceLayoutPolicy.columns(isRegularWidth: true, width: 1_024))
        let two = try #require(PadWorkspaceLayoutPolicy.columns(isRegularWidth: true, width: 920))
        #expect(width.width(in: wide) == 368)
        width.resize(by: 20, in: wide, commit: false)
        width.resize(by: 50, in: wide, commit: false)
        #expect(width.width(in: wide) == 418)
        #expect(PadWorkspaceColumnWidth(defaults: defaults).width(in: wide) == 368)
        width.cancel()
        #expect(width.width(in: wide) == 368)
        width.resize(by: 500, in: wide, commit: true)
        #expect(width.width(in: wide) == 502)
        #expect(width.width(in: two) == 479)
        #expect(width.width(in: narrow) == 332)
        width.resize(by: 0, in: narrow, commit: true)
        #expect(PadWorkspaceColumnWidth(defaults: defaults).width(in: wide) == 502)
        width.resize(by: -10, in: narrow, commit: false)
        #expect(width.width(in: narrow) == 322)
        width.resize(by: -500, in: narrow, commit: true)
        #expect(width.width(in: narrow) == 294)
        #expect(PadWorkspaceColumnWidth(defaults: defaults).width(in: wide) == 294)
    }

    @Test func compactSettingsNavigateIntoDetailsInsteadOfSelectingAnInvisibleSplitColumn() {
        #expect(PadSettingsNavigationPolicy.usesStack(isCompactWidth: true))
        #expect(!PadSettingsNavigationPolicy.usesStack(isCompactWidth: false))
    }

    @Test func originalResponseArrivingAfterReceiptSettlementDoesNotReportMismatch() async throws {
        let name = "corptie-ipad-command-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CompletedCommandProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://slow-command.invalid")!),
            bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        let workspace = PadWorkspace(defaults: defaults)
        try workspace.installCommandSession()
        workspace.drafts["session:a"] = "/goal test"
        let worker = Task { await workspace.command(connection) }
        for _ in 0..<100 where workspace.pending == nil { try await Task.sleep(for: .milliseconds(1)) }
        let pending = try #require(workspace.pending)
        #expect(pending.sessionID == "logical:a")
        #expect(pending.receiptSessionID == "session:a")
        let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "sessionId": "session:a",
            "requestId": pending.requestID, "kind": "conversation_command", "status": "completed", "updatedAt": "now"])
        workspace.settle(try JSONDecoder().decode(ClientCommandReceipt.self, from: data))
        await worker.value
        #expect(workspace.pending == nil)
        #expect(workspace.status.isEmpty)
        #expect(connection.notice.isEmpty)
        #expect(workspace.drafts["session:a"] == "")
    }

    @Test func slashSubmissionUsesCommandRouteAndPreservesHistory() async throws {
        let name = "corptie-ipad-command-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CompletedCommandProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://command.invalid")!),
            bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        let workspace = PadWorkspace(defaults: defaults)
        try workspace.installCommandSession()
        workspace.messages = [ClientMessage(id: "history", text: "保留历史")]
        workspace.drafts["session:a"] = "/goal test"
        await workspace.command(connection)
        #expect(workspace.pending == nil)
        #expect(defaults.data(forKey: "pendingCommand") == nil)
        #expect(workspace.drafts["session:a"] == "")
        #expect(workspace.visibleMessages.map(\.id) == ["history", "command:result"])
        #expect(workspace.visibleMessages.last?.type == "commandExecution")
        #expect(workspace.refreshWorker == nil && !workspace.inventoryDirty)
        #expect(workspace.outgoingStates.isEmpty)
        #expect(workspace.status.isEmpty)
        #expect(connection.notice.isEmpty)
        workspace.applyLatestWindow(workspace.visibleMessages, cursor: nil, revision: 1)
        #expect(workspace.visibleMessages.map(\.id) == ["history", "command:result"])
        #expect(workspace.outgoingMessages["session:a"]?.isEmpty == true)
    }

    @Test func completedCommandKeepsEditedDraftAndStaysInOriginalConversation() throws {
        let name = "corptie-ipad-command-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "logical:a"
        workspace.drafts["logical:a"] = "/goal test"
        workspace.pending = PendingCommand(requestID: "request_123", sessionID: "session:a",
            kind: "conversation_command", serverID: "server:a", address: "https://example.invalid", draftSessionID: "logical:a")
        workspace.captureSubmission(requestID: "request_123", sessionID: "logical:a")
        workspace.drafts["logical:a"] = "新草稿"
        workspace.selection = "logical:b"
        let receipt = try JSONDecoder().decode(ClientCommandReceipt.self, from: Data(#"{"schemaVersion":1,"sessionId":"session:a","requestId":"request_123","kind":"conversation_command","status":"completed","updatedAt":"now","commandResult":{"text":"目标已设置","truncated":false,"messageId":"command:result"}}"#.utf8))
        workspace.settle(receipt)
        #expect(workspace.pending == nil)
        #expect(workspace.drafts["logical:a"] == "新草稿")
        #expect(workspace.visibleMessages.isEmpty)
        #expect(workspace.outgoingMessages["logical:a"]?.first?.text == "目标已设置")
    }

    @Test func slashAttachmentsAreNotSilentlyDiscarded() async throws {
        let name = "corptie-ipad-command-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        try workspace.installCommandSession()
        workspace.capabilities = try JSONDecoder().decode(ClientSessionCapabilities.self, from: Data(
            #"{"schemaVersion":1,"sessionId":"session:a","readMessages":true,"send":{"available":true},"stop":{"available":false},"sendImages":true}"#.utf8))
        workspace.drafts["session:a"] = "/goal test"
        workspace.draftImages["session:a"] = [ClientDraftImage(fileName: "test.png", data: Data([1]))]
        let connection = PadConnection()
        connection.connected = true
        await workspace.command(connection)
        #expect(workspace.pending == nil)
        #expect(workspace.status.contains("单独发送"))
        #expect(workspace.drafts["session:a"] == "/goal test")
        #expect(workspace.draftImages["session:a"]?.count == 1)
    }

    @Test func sendRefreshPreservesHistoryAndReconcilesExactlyOneOutgoingMessage() throws {
        let workspace = PadWorkspace()
        workspace.selection = "session:a"
        let history = ClientMessage(id: "history", text: "previous")
        let outgoing = ClientMessage(id: "client:send", text: "new message")
        workspace.messages = [history]
        workspace.before = "earlier"
        workspace.lastTimelineRevision = 10
        workspace.outgoingMessages["session:a"] = [outgoing]
        workspace.outgoingStates[outgoing.id] = "Sent"
        workspace.applyLatestWindow([], cursor: nil, revision: 11)
        #expect(workspace.visibleMessages.map(\.id) == [history.id, outgoing.id])
        #expect(workspace.before == "earlier")
        let processing = try JSONDecoder().decode(ClientMessage.self, from: Data(#"{"id":"client:send","type":"userMessage","text":"new message","userMessageStatus":"processing"}"#.utf8))
        workspace.applyLatestWindow([history, processing], cursor: nil, revision: 12)
        #expect(workspace.visibleMessages.map(\.id) == [history.id, outgoing.id])
        #expect(workspace.outgoingMessages["session:a"]?.isEmpty == true)
        #expect(workspace.outgoingStates[outgoing.id] == nil)
        #expect(workspace.messages.last?.userMessageStatus == "processing")
        workspace.applyLatestWindow([], cursor: nil, revision: 11)
        workspace.applyLatestWindow([], cursor: nil, revision: 12)
        #expect(workspace.messages.count == 2)
        workspace.selection = "session:b"
        #expect(workspace.visibleMessages.isEmpty)
        #expect(workspace.lastTimelineRevision == nil)
    }

    @Test func sharedMessageStateNeverEquatesReceiptAcceptanceWithProcessing() {
        #expect(UserMessageProcessingState(authoritativeValue: nil, legacyStatus: "accepted") == nil)
        #expect(UserMessageProcessingState(authoritativeValue: nil, legacyStatus: "running") == .processing)
        #expect(UserMessageProcessingState(authoritativeValue: "consumed", legacyStatus: "running") == .consumed)
        #expect(UserMessageProcessingState(authoritativeValue: "future", legacyStatus: "running") == nil)
        #expect(ClientSessionAPI.messageID(deviceID: "device:one", requestID: "request_123") == "client:e1257168015d1940a75d46870e4a8d7b50f29d38f1d7506c461ff2111cc06b26")
    }
    @Test func startupWithoutSavedBackendFinishesAndDoesNotRetryAfterDisconnect() async {
        let connection = PadConnection()
        connection.address = ""
        connection.serverID = ""
        await connection.restoreLastConnection()
        #expect(!connection.restoringConnection)
        #expect(!connection.connected)
        connection.disconnect()
        let notice = connection.notice
        connection.address = "invalid"
        connection.serverID = "server:test"
        await connection.restoreLastConnection()
        #expect(connection.notice == notice)
        #expect(!connection.connected)
    }

    @Test func startupFailureReturnsToConnectionPage() async {
        let connection = PadConnection()
        connection.address = "invalid"
        connection.serverID = "server:test"
        await connection.restoreLastConnection()
        #expect(!connection.restoringConnection)
        #expect(!connection.connected)
        #expect(!connection.lanConnectionNotice.isEmpty)
    }

    @Test func scanValidatesBeforeReplacingFieldsAndDoesNotPersistSecret() throws {
        let connection = PadConnection()
        let savedAddress = UserDefaults.standard.string(forKey: "serverAddress")
        connection.address = "https://previous.local"
        connection.hasSavedPairing = true
        #expect(throws: (any Error).self) { try connection.applyPairingCode("https://not-a-pairing-code") }
        #expect(connection.address == "https://previous.local")
        let code = DevicePairingCode(address: "https://mac.local:8443", serverId: "server:scan",
            pairingId: UUID().uuidString, pairingSecret: String(repeating: "a", count: 43),
            expiresAt: Date().timeIntervalSince1970 * 1000 + 300_000)
        try connection.applyPairingCode(code.encoded())
        #expect(connection.address == code.address)
        #expect(connection.serverID == code.serverId)
        #expect(connection.secret == code.pairingSecret)
        #expect(!connection.connected)
        #expect(connection.claim == nil)
        #expect(!connection.hasSavedPairing)
        #expect(UserDefaults.standard.string(forKey: "serverAddress") == savedAddress)
        connection.busy = true
        #expect(throws: (any Error).self) { try connection.applyPairingCode(code.encoded()) }
    }
    @Test func paginationPreservesIdentityAndReplacesUpdatedRows() {
        struct Row: Identifiable { let id: String; let value: Int }
        let rows = PadWorkspace.merge([Row(id: "a", value: 1), Row(id: "b", value: 2)], [Row(id: "a", value: 3), Row(id: "c", value: 4)])
        #expect(rows.map(\.id) == ["a", "b", "c"])
        #expect(rows.map(\.value) == [3, 2, 4])
    }

    @Test func resizeDoesNotCreateHistoryRequestsOrConsumeTheNextCursor() {
        func requests(geometryEvents: Int) -> [String] {
            var gate = PadHistoryAutoLoadGate()
            var issued: [String] = []
            func publish(_ cursor: String, top: Bool = true, user: Bool = false, short: Bool = false,
                         loading: Bool = false, busy: Bool = false) {
                if let request = gate.requestCursor(scope: "conversation", before: cursor,
                    nearTop: top, userInitiated: user, underfilled: short, isLoading: loading, connectionBusy: busy) {
                    issued.append(request)
                }
            }
            for _ in 0..<geometryEvents { publish("p0") }
            publish("p0", user: true)
            publish("p1", short: true, loading: true)
            publish("p1", short: true)
            for _ in 0..<geometryEvents { publish("p1", short: true) }
            publish("p2", top: false)
            publish("p2", user: true, busy: true)
            for _ in 0..<geometryEvents { publish("p2") }
            publish("p2", user: true)
            return issued
        }
        let expected = requests(geometryEvents: 0)
        #expect(expected == ["p0", "p1", "p2"])
        #expect(requests(geometryEvents: 64) == expected)
    }

    @Test func historyAutoLoadRequiresReaderPositionAndRearmsForNewCursor() {
        var gate = PadHistoryAutoLoadGate()
        #expect(gate.requestCursor(scope: "s1", before: "p1", nearTop: false, userInitiated: true, underfilled: false,
                                   isLoading: false, connectionBusy: false) == nil)
        #expect(gate.requestCursor(scope: "s1", before: "p1", nearTop: true, userInitiated: false, underfilled: false,
                                   isLoading: false, connectionBusy: false) == nil)
        #expect(gate.requestCursor(scope: "s1", before: "p1", nearTop: true, userInitiated: true, underfilled: false,
                                   isLoading: false,
                                   connectionBusy: false) == "p1")
        #expect(gate.requestCursor(scope: "s1", before: "p1", nearTop: true, userInitiated: true, underfilled: false,
                                   isLoading: false,
                                   connectionBusy: false) == nil)
        #expect(gate.requestCursor(scope: "s1", before: "p2", nearTop: true, userInitiated: true, underfilled: false,
                                   isLoading: false, connectionBusy: false) == "p2")
        #expect(gate.requestCursor(scope: "s2", before: "p1", nearTop: true, userInitiated: true, underfilled: false,
                                   isLoading: false, connectionBusy: false) == "p1")
    }

    @Test func historyAutoLoadBootstrapsUnderfilledTimelineWithoutDuplicateRequests() {
        var gate = PadHistoryAutoLoadGate()
        for index in 1...4 {
            let cursor = "p\(index)"
            #expect(gate.requestCursor(scope: "s1", before: cursor, nearTop: true, userInitiated: false, underfilled: true,
                                       isLoading: false,
                                       connectionBusy: false) == cursor)
            #expect(gate.requestCursor(scope: "s1", before: cursor, nearTop: true, userInitiated: false, underfilled: true,
                                       isLoading: false,
                                       connectionBusy: false) == nil)
        }
        #expect(gate.requestCursor(scope: "s1", before: "p5", nearTop: true, userInitiated: false, underfilled: true,
                                   isLoading: false,
                                   connectionBusy: false) == nil)
        #expect(gate.requestCursor(scope: "s2", before: "p5", nearTop: true, userInitiated: false, underfilled: true,
                                   isLoading: false, connectionBusy: false) == "p5")
    }

    @Test func historyAutoLoadDoesNotConsumeTriggerWhileTransportIsBusy() {
        var gate = PadHistoryAutoLoadGate()
        #expect(gate.requestCursor(scope: "s1", before: "p1", nearTop: true, userInitiated: true, underfilled: false,
                                   isLoading: true,
                                   connectionBusy: false) == nil)
        #expect(gate.requestCursor(scope: "s1", before: "p1", nearTop: true, userInitiated: true, underfilled: false,
                                   isLoading: false,
                                   connectionBusy: true) == nil)
        #expect(gate.requestCursor(scope: "s1", before: "p1", nearTop: true, userInitiated: true, underfilled: false,
                                   isLoading: false,
                                   connectionBusy: false) == "p1")
    }

    @Test func missingSessionIsOnlyUnavailableAfterInventoryIsComplete() throws {
        let workspace = PadWorkspace()
        workspace.inventoryComplete = false
        #expect(!workspace.sessionIsKnownUnavailable("session:missing"))
        workspace.inventoryComplete = true
        #expect(workspace.sessionIsKnownUnavailable("session:missing"))
        let session = try JSONDecoder().decode(ClientSession.self, from: Data(#"{"id":"session:known","title":"Known","sessionKind":"worker","executionStatus":"completed","updatedAt":"now"}"#.utf8))
        workspace.sessions = [session]
        workspace.rebuildGroups()
        #expect(!workspace.sessionIsKnownUnavailable("session:known"))
    }

    @Test func restartRetainsUnknownCommandAndMatchingReceiptNeverErasesNewDraft() throws {
        let name = "corptie-ipad-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let command = PendingCommand(requestID: "request_123", sessionID: "session:a", kind: "send", serverID: "server:a", address: "https://example.invalid")
        defaults.set(try JSONEncoder().encode(command), forKey: "pendingCommand")
        let workspace = PadWorkspace(defaults: defaults)
        #expect(workspace.pending?.requestID == "request_123")
        workspace.drafts["session:a"] = "Keep me"
        workspace.draftImages["session:a"] = [ClientDraftImage(fileName: "test.png", data: Data([1]))]
        workspace.draftMentions["session:a"] = [ClientDraftMention(targetType: "project", targetId: "project:a", displayName: "A")]
        func receipt(_ id: String, _ status: String) throws -> ClientCommandReceipt {
            try JSONDecoder().decode(ClientCommandReceipt.self, from: Data("{\"schemaVersion\":1,\"sessionId\":\"session:a\",\"requestId\":\"\(id)\",\"kind\":\"send\",\"status\":\"\(status)\",\"updatedAt\":\"now\"}".utf8))
        }
        workspace.settle(try receipt("request_123", "unknown"))
        #expect(workspace.pending != nil)
        workspace.settle(try receipt("other", "accepted"))
        #expect(workspace.pending != nil)
        #expect(workspace.drafts["session:a"] == "Keep me")
        #expect(workspace.draftImages["session:a"]?.count == 1)
        #expect(workspace.draftMentions["session:a"]?.count == 1)
        workspace.settle(try receipt("request_123", "accepted"))
        #expect(workspace.pending == nil)
        #expect(workspace.status.isEmpty)
        #expect(workspace.drafts["session:a"] == "Keep me")
        #expect(workspace.draftImages["session:a"]?.count == 1)
        #expect(workspace.draftMentions["session:a"]?.count == 1)
        #expect(PadWorkspace(defaults: defaults).pending == nil)
    }

    @Test func rejectedMessageDoesNotBecomeUncertainAndDoesNotLockComposer() throws {
        let name = "corptie-rejection-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session:a"
        workspace.drafts["session:a"] = "/goal build something"
        workspace.pending = PendingCommand(requestID: "request_123", sessionID: "session:a",
            kind: "send", serverID: "server:a", address: "https://example.invalid")
        workspace.outgoingRequestIDs["request_123"] = "client:a"
        workspace.outgoingStates["client:a"] = "Sending"
        workspace.messages = [ClientMessage(id: "history", text: "previous")]
        #expect(workspace.rejectBeforeDispatch(ClientServiceFailure(statusCode: 400, code: "INVALID_MESSAGE"), requestID: "request_123"))
        #expect(workspace.pending == nil)
        #expect(workspace.outgoingStates["client:a"]?.contains("发送失败") == true)
        #expect(workspace.outgoingStates["client:a"]?.contains("待核对") == false)
        #expect(workspace.drafts["session:a"] == "/goal build something")
        #expect(workspace.messages.count == 1)
        #expect(workspace.conversationErrors.map(\.text) == [workspace.status])

        workspace.pending = PendingCommand(requestID: "request_456", sessionID: "session:a",
            kind: "send", serverID: "server:a", address: "https://example.invalid")
        workspace.outgoingMessages["session:a"] = [ClientMessage(id: "client:b", text: "input")]
        workspace.outgoingRequestIDs["request_456"] = "client:b"
        workspace.outgoingStates["client:b"] = "Sending"
        #expect(workspace.rejectBeforeDispatch(ClientServiceFailure(statusCode: 400, code: "INVALID_MESSAGE"), requestID: "request_456"))
        #expect(workspace.conversationErrors.map(\.id) == ["client:b"])
        #expect(workspace.status.isEmpty)
        workspace.outgoingStates["client:b"] = "Sending"
        #expect(workspace.conversationErrors.isEmpty)
    }

    @Test func timeoutConflictAndUnstructuredHTTPFailureRetainRequestIdentity() {
        let name = "corptie-uncertain-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.pending = PendingCommand(requestID: "request_123", sessionID: "session:a",
            kind: "send", serverID: "server:a", address: "https://example.invalid")
        for error: any Error in [URLError(.timedOut),
            ClientServiceFailure(statusCode: 409, code: "IDEMPOTENCY_CONFLICT"),
            ClientConnectionError.httpStatus(400),
            ClientServiceFailure(statusCode: 500, code: "UNKNOWN_ERROR")] {
            #expect(!workspace.rejectBeforeDispatch(error, requestID: "request_123"))
            #expect(workspace.pending?.requestID == "request_123")
        }
        #expect(!workspace.rejectBeforeDispatch(ClientServiceFailure(statusCode: 400, code: "INVALID_MESSAGE"), requestID: "other"))
    }

    @Test func acceptanceOnlyClearsUnmodifiedSubmissionSnapshot() throws {
        let name = "corptie-snapshot-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        let receipt = try JSONDecoder().decode(ClientCommandReceipt.self, from: Data(#"{"schemaVersion":1,"sessionId":"session:a","requestId":"request_123","kind":"send","status":"accepted","updatedAt":"now"}"#.utf8))
        for edited in [false, true] {
            workspace.pending = PendingCommand(requestID: "request_123", sessionID: "session:a",
                kind: "send", serverID: "server:a", address: "https://example.invalid")
            workspace.drafts["session:a"] = "submitted"
            workspace.captureSubmission(requestID: "request_123", sessionID: "session:a")
            if edited {
                workspace.drafts["session:a"] = "new text"
                workspace.drafts["session:a"] = "submitted" // Same text, different edit revision.
            }
            workspace.settle(receipt)
            #expect(workspace.drafts["session:a"] == (edited ? "submitted" : ""))
            #expect(workspace.pending == nil)
        }
    }

    @Test func actualHTTPRejectionSettlesPendingWithoutLosingDraft() async throws {
        let name = "corptie-http-rejection-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RejectedCommandProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://command.invalid")!),
            bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        let workspace = PadWorkspace(defaults: defaults)
        try workspace.installCommandSession()
        workspace.drafts["session:a"] = "/goal test"
        await workspace.command(connection)
        #expect(workspace.pending == nil)
        #expect(defaults.data(forKey: "pendingCommand") == nil)
        #expect(workspace.drafts["session:a"] == "/goal test")
        #expect(connection.notice.contains("消息未发送"))
    }

    @Test func selectingAnotherSessionNeverCarriesMessagesOrCapabilities() {
        let workspace = PadWorkspace()
        workspace.status = "old receipt"
        workspace.conversationNotice = "old error"
        workspace.before = "old-anchor"
        workspace.configuringComposer = true
        let composerGeneration = workspace.composerGeneration
        workspace.clearSelectionState()
        #expect(workspace.before == nil)
        #expect(workspace.capabilities == nil)
        #expect(workspace.status.isEmpty)
        #expect(workspace.conversationNotice.isEmpty)
        #expect(!workspace.configuringComposer)
        #expect(workspace.composerConfiguration == nil)
        #expect(workspace.composerGeneration > composerGeneration)
    }

    @Test func emptyRealtimeComposerDoesNotEraseAConfigurationLoadedSeparately() throws {
        let workspace = PadWorkspace()
        let supported = try JSONDecoder().decode(ClientSessionCapabilities.self, from: Data(#"{"schemaVersion":1,"sessionId":"session:a","readMessages":true,"send":{"available":true},"stop":{"available":true},"composer":true}"#.utf8))
        let unsupported = try JSONDecoder().decode(ClientSessionCapabilities.self, from: Data(#"{"schemaVersion":1,"sessionId":"session:a","readMessages":true,"send":{"available":true},"stop":{"available":true},"composer":false}"#.utf8))
        let configuration = try JSONDecoder().decode(ClientComposerConfiguration.self, from: Data(#"{"schemaVersion":1,"sessionId":"session:a","currentModel":"gpt-6.1-sol","currentReasoningLevel":"high","models":[{"id":"gpt-6.1-sol","name":"GPT-6.1 Sol","reasoningLevels":["high"],"defaultReasoningLevel":"high"}],"switchModel":{"available":true},"switchReasoning":{"available":true}}"#.utf8))

        workspace.selection = "session:a"
        workspace.capabilities = supported
        workspace.composerConfiguration = configuration
        let legacy = try JSONDecoder().decode(ClientTimelineSnapshot.self, from: Data(#"{"schemaVersion":2,"kind":"snapshot","sessionId":"session:a","revision":1,"messages":{"schemaVersion":1,"sessionId":"session:a","items":[],"hasEarlier":false},"capabilities":{"schemaVersion":1,"sessionId":"session:a","composer":false}}"#.utf8))
        workspace.applyRealtimeTimeline(legacy)
        #expect(workspace.capabilities?.stop.available == true)
        #expect(workspace.composerConfiguration?.currentModel == "gpt-6.1-sol")

        workspace.capabilities = unsupported
        #expect(workspace.composerConfiguration == nil)
    }

    @Test func structuredNotFoundDoesNotClaimAnActiveSessionWasArchived() {
        let message = PadConnection.explain(ClientServiceFailure(statusCode: 404, code: "SESSION_NOT_AVAILABLE"))
        #expect(message.contains("归档") == false)
        #expect(message.contains("刷新"))
    }

    @Test func conversationLoadIsNotDroppedByBackgroundWorkAndUsesResolvedSessionID() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ConversationProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://conversation.invalid")!),
            bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        connection.busy = true
        connection.notice = "stale error"
        ConversationProtocol.paths = []
        let workspace = PadWorkspace()
        workspace.selection = "logical:test"

        await workspace.load(connection)

        #expect(workspace.conversationNotice.isEmpty)
        #expect(workspace.capabilities?.sessionId == "session:resolved")
        #expect(workspace.messages.first?.text == "available")
        #expect(ConversationProtocol.paths.contains("/client/v1/sessions/session:resolved/messages"))
    }

    @Test func serializedOperationsRejectConcurrentDuplicate() async {
        let connection = PadConnection()
        var calls = 0
        await connection.perform {
            calls += 1
            await connection.perform { calls += 1 }
        }
        #expect(calls == 1)
        #expect(!connection.busy)
    }
}

private final class CompletedCommandProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        #expect(request.url?.path == "/client/v1/sessions/logical:a/conversation-commands")
        #expect(request.httpMethod == "POST")
        var data = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 1024)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                data.append(contentsOf: buffer.prefix(count))
            }
        }
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        #expect(body?["name"] as? String == "goal")
        #expect(body?["arguments"] as? String == "test")
        #expect(body?["confirmed"] as? Bool == false)
        let json: [String: Any] = ["schemaVersion": 1, "sessionId": "session:a",
            "requestId": body?["requestId"] as? String ?? "invalid", "kind": "conversation_command",
            "status": "completed", "updatedAt": "now",
            "commandResult": ["text": "目标已设置", "truncated": false, "messageId": "command:result"]]
        let responseData = try! JSONSerialization.data(withJSONObject: json)
        let deliver: @Sendable () -> Void = { [self] in
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200,
                httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: responseData)
            client?.urlProtocolDidFinishLoading(self)
        }
        if request.url?.host == "slow-command.invalid" {
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.1, execute: deliver)
        } else { deliver() }
    }
    override func stopLoading() {}
}

private final class RejectedCommandProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 400,
            httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"code":"INVALID_MESSAGE"}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class ConversationProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var paths: [String] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url!.path
        Self.paths.append(path)
        let json = path.hasSuffix("/capabilities")
            ? #"{"schemaVersion":1,"sessionId":"session:resolved","readMessages":true,"send":{"available":true},"stop":{"available":false}}"#
            : #"{"schemaVersion":1,"sessionId":"session:resolved","hasEarlier":false,"items":[{"id":"item:1","type":"agentMessage","text":"available"}]}"#
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200,
            httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
