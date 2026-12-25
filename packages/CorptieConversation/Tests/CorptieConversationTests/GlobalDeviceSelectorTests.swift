import CorptieClientCore
import Foundation
import SwiftUI
import Testing
@testable import CorptieConversation

@MainActor
struct GlobalDeviceSelectorTests {
    private let devices = [
        GlobalDeviceOption(id: "local", name: "Mac", icon: .macMini),
        GlobalDeviceOption(id: "a", name: "Build", icon: .windows, detail: "SSH"),
        GlobalDeviceOption(id: "b", name: "Build", icon: .windows, detail: "需手动连接"),
        GlobalDeviceOption(id: "c", name: String(repeating: "Remote", count: 40), icon: .ubuntu)
    ]

    @Test func warningIncludesOverflowButNeverAnUnselectedDeviceOrASearchResult() throws {
        let issue = GlobalDeviceOption(id: "failed", name: "Build", issue: "Directory timed out")
        let options = devices + [issue]
        #expect(!GlobalDeviceSelector.preview(options, selection: nil).shown.contains(issue))
        #expect(GlobalDeviceSelector.hasIssue(options, selection: nil))
        #expect(GlobalDeviceSelector.hasIssue(options, selection: ["local", "failed"]))
        #expect(!GlobalDeviceSelector.hasIssue(options, selection: ["local", "a"]))
        #expect(!GlobalDeviceSelector.hasIssue(devices, selection: nil))
        #expect(GlobalDeviceOption.matching("timed out", in: options) == [issue])
        #expect(GlobalDeviceOption.matching("Build", in: options).count == 3)
    }

    @Test func multipleRoutesRemainOneSelectableDeviceRegardlessOfConnection() {
        let mac = GlobalDeviceOption(id: "mac", name: "Studio", detail: "已配对", routes: [.lan, .cloud])
        let server = GlobalDeviceOption(id: "server", name: "Build", detail: "已连接", routes: [.ssh], state: .online)
        let options = [mac, server]
        #expect(GlobalDeviceOption.matching("cloud", in: options) == [mac])
        #expect(GlobalDeviceOption.matching("局域网", in: options) == [mac])
        #expect(GlobalDeviceOption.matching("ssh", in: options) == [server])
        #expect(GlobalDeviceSelector.toggling("server", in: nil, devices: options) == ["mac"])
        #expect(mac.state == nil)
        #expect(server.state == .online)
    }

    #if os(macOS)
    @Test func circularTriggerExcludesOutsideClicksAndSquareCorners() {
        let bounds = CGRect(x: 10, y: 20, width: 46, height: 46)
        #expect(CardPlacement.hitsToggle(CGPoint(x: 33, y: 43), in: bounds))
        #expect(CardPlacement.hitsToggle(CGPoint(x: 55, y: 43), in: bounds))
        #expect(!CardPlacement.hitsToggle(CGPoint(x: 11, y: 21), in: bounds))
        #expect(!CardPlacement.hitsToggle(CGPoint(x: 33, y: 67), in: bounds))
        #expect(!CardPlacement.hitsToggle(.zero, in: .zero))
    }
    #endif

    @Test func searchOnlyFiltersDisplayedRowsAndNamesNeedNotBeUnique() {
        #expect(GlobalDeviceOption.matching(" build ", in: devices).map(\.id) == ["a", "b"])
        #expect(GlobalDeviceOption.matching("连接", in: devices).map(\.id) == ["b"])
        #expect(GlobalDeviceOption.matching("", in: devices) == devices)
        #expect(GlobalDeviceOption.matching("missing", in: devices).isEmpty)
        let selected = GlobalDeviceSelector.toggling("b", in: nil, devices: devices)
        #expect(selected == ["local", "a", "c"])
        let restored = GlobalDeviceSelector.toggling("b", in: selected, devices: devices)
        #expect(restored == nil)
        #expect(GlobalDeviceSelector.preview(devices, selection: restored).shown == devices)
        #expect(GlobalDeviceSelector.toggling("c", in: ["c"], devices: devices) == nil)
        #expect(GlobalDeviceSelector.toggling("a", in: ["b", "offline"], devices: devices) == ["a", "b", "offline"])
        let subset = GlobalDeviceSelector.preview(devices, selection: ["b", "c"])
        #expect(subset.shown.map(\.id) == ["b", "c"])
        let colors = devices.map { DeviceBadgeColors.color(for: $0.id, icon: $0.icon) }
        #expect(colors[1] != colors[2])
        #expect(subset.shown.map { DeviceBadgeColors.color(for: $0.id, icon: $0.icon) } == [colors[2], colors[3]])
        let reversed = GlobalDeviceOption.matching("Build", in: Array(devices.reversed()))
        #expect(reversed.map { DeviceBadgeColors.color(for: $0.id, icon: $0.icon) } == [colors[2], colors[1]])
    }

    @Test func deviceFamiliesAndDisplayMetadataAreIndependentOfGrants() throws {
        #expect(DeviceIcon.appleModel("Mac16,10") == .macMini)
        #expect(DeviceIcon.appleModel("Macmini9,1") == .macMini)
        #expect(DeviceIcon.appleModel("Mac16,9") == .macStudio)
        #expect(DeviceIcon.appleModel("Mac17,4") == .macBookAir)
        #expect(DeviceIcon.appleModel("Mac17,5") == .macBookNeo)
        #expect(DeviceIcon.appleModel("iPhone16,1") == .iphone)
        #expect(DeviceIcon.appleModel("iPad14,1") == .ipad)
        #expect(DeviceIcon.appleModel("Mac99,1") == .mac)
        let hostID = UUID()
        let principal = UUID()
        let initial = ClientSharedHost(hostId: hostID, name: "Host", scope: "workspace", principalId: principal)
        let reported = ClientSharedHost(hostId: hostID, name: "Host", scope: "workspace", principalId: principal, deviceIcon: .centos)
        #expect(initial.sameRoute(as: reported))
        #expect(!initial.sameRoute(as: ClientSharedHost(hostId: hostID, name: "Host", scope: "workspace", principalId: UUID())))
        let invalid = try JSONDecoder().decode(DeviceIcon.self, from: Data(#""../bad.svg""#.utf8))
        #expect(invalid == .computer)
    }

    #if os(macOS)
    @Test func sharedCatalogHasEveryDeviceFamily() throws {
        #expect(DeviceBadge.asset(for: .iphone).name == "device-iphone")
        #expect(DeviceBadge.asset(for: .ipad).name == "device-ipad")
        for icon in DeviceIcon.allCases {
            let (name, fileExtension) = DeviceBadge.asset(for: icon)
            if let url = Bundle.module.url(forResource: name, withExtension: fileExtension,
                                           subdirectory: "DeviceIcons.xcassets/\(name).imageset") {
                #expect(NSImage(contentsOf: url)?.isValid == true, "Unreadable image for \(icon.rawValue): \(name).\(fileExtension)")
            } else {
                #expect(Bundle.module.image(forResource: name) != nil, "Missing asset for \(name)")
            }
        }
    }
    #endif

    @Test func previewCountsOverflowAndSelectionsAwaitingDiscovery() {
        let directory = devices + (4..<10).map { GlobalDeviceOption(id: "\($0)", name: "Mac", icon: .mac) }
        for (count, visible) in [(0, 0), (1, 1), (2, 2), (3, 3), (4, 4), (5, 3), (10, 3)] {
            let preview = GlobalDeviceSelector.preview(Array(directory.prefix(count)), selection: nil)
            #expect(preview.shown == Array(directory.prefix(visible)))
            #expect(preview.remaining == count - visible)
        }
        let five = GlobalDeviceSelector.preview(directory, selection: ["a", "b", "c", "4", "5"])
        #expect(five.shown.map(\.id) == ["a", "b", "c"])
        #expect(five.remaining == 2)
        let partial = GlobalDeviceSelector.preview(devices, selection: ["b", "offline"])
        #expect(partial.shown == [devices[2]])
        #expect(partial.remaining == 1)
        let missing = GlobalDeviceSelector.preview(devices, selection: ["offline"])
        #expect(missing.shown.isEmpty)
        #expect(missing.remaining == 1)
    }

    @Test func workbenchIdentityFitsBesideLongNamesAndDeviceCounts() throws {
        #expect(AccountIdentityLabel.Style.workbench.avatarSize == 32)
        let scopes: [Set<String>?] = [nil, ["c"], ["a", "b"], ["pending"]]
        for ids in scopes {
            for scheme in [ColorScheme.light, .dark] {
                let row = HStack(spacing: 6) {
                    AccountIdentityLabel(signedIn: false, style: .workbench, needsLogin: false)
                        .frame(minWidth: 44, minHeight: 44)
                    Spacer(minLength: 0)
                    GlobalDeviceSelector(devices: devices, selection: .constant(ids), diameter: 34,
                                         showsName: true, manageDevices: {})
                        .frame(maxWidth: 144, alignment: .trailing).layoutPriority(1)
                }
                .environment(\.colorScheme, scheme)
                let renderer = ImageRenderer(content: row)
                renderer.proposedSize = ProposedViewSize(width: 218, height: nil)
                let image = try #require(renderer.cgImage)
                #expect(image.width == 218 && image.height == 44)
            }
        }
    }

    @Test func bothButtonSizesAreStableAcrossCountsAndAppearances() throws {
        for options in [[], Array(devices.prefix(1)), devices, devices + [
            GlobalDeviceOption(id: "offline", name: "Remote", issue: "Offline")
        ]] {
            for scheme in [ColorScheme.light, .dark] {
                for diameter: CGFloat in [46, 60] {
                    let ids: Set<String>? = options.count == 1 ? ["local"] : nil
                    let button = GlobalDeviceSelector(devices: options, selection: .constant(ids), diameter: diameter, manageDevices: {})
                        .environment(\.colorScheme, scheme)
                    let renderer = ImageRenderer(content: button)
                    renderer.scale = 1
                    let image = try #require(renderer.cgImage)
                    #expect(image.width == Int(diameter) && image.height == Int(diameter))
                }
            }
        }
        #expect(AccountIdentityLabel.Style.phoneWorkbench.avatarSize == 44)
        #expect(AccountIdentityLabel.Style.desktopWorkbench.avatarSize == 32)
        #expect(AccountIdentityLabel.displayEmail(" linmu@example.com ") == "linmu@example.com")
        #expect(AccountIdentityLabel.displayEmail("a@example.com") == "a@example.com")
        #expect(AccountIdentityLabel.displayEmail("a@@example.com") == nil)
        #expect(AccountIdentityLabel.displayEmail(nil) == nil)
    }

    @Test func accountOverviewPrioritizesTheCurrentAndConnectedDevicesOnlyOnce() throws {
        let devices = try (1...5).map { index in
            let json = """
            {"id":"00000000-0000-0000-0000-00000000000\(index)","kind":"mac","deviceIcon":"mac-mini","displayName":"Mac \(index)",
             "publicKeyAlgorithm":"X25519","publicKey":"key","authEpoch":1,
             "createdAt":0,"updatedAt":0,"lastSeenAt":0}
            """
            return try JSONDecoder().decode(CloudDevice.self, from: Data(json.utf8))
        }
        let directory = AccountDeviceDirectory.prepare(devices, current: devices[4].id, preferred: devices[3].id)
        #expect(directory.preview.first?.device.deviceIcon == .macMini)
        #expect(directory.preview.map(\.device) == [devices[4], devices[3], devices[0]])
        #expect(directory.entries.prefix(3).map(\.id) == directory.preview.map(\.id))
        let same = AccountDeviceDirectory.prepare(devices, current: devices[1].id, preferred: devices[1].id)
        #expect(same.preview.map(\.device) == [devices[1], devices[0], devices[2]])
        #expect(AccountDeviceDirectory.empty.preview.isEmpty)
    }

    @Test func oneRowPerActiveIdentityEvenWhenNamesMatch() throws {
        func make(_ kind: String = "mac", name: String = "Mac mini", revoked: Bool = false) throws -> CloudDevice {
            let json = """
            {"id":"\(UUID())","kind":"\(kind)","displayName":"\(name)","publicKeyAlgorithm":"X25519",
             "publicKey":"\(UUID())","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0,
             "revokedAt":\(revoked ? "1" : "null")}
            """
            return try JSONDecoder().decode(CloudDevice.self, from: Data(json.utf8))
        }
        let older = try make(), current = try make(), revoked = try make(revoked: true)
        let phone = try make("mobile"), studio = try make(name: "Studio")
        let devices = [revoked, older, phone, current, older, studio]
        let directory = AccountDeviceDirectory.prepare(devices, current: phone.id, preferred: current.id)
        #expect(directory.deviceCount == 4)
        #expect(directory.entries.map(\.device) == [phone, current, older, studio])
        #expect(directory.preview.map(\.id) == [phone.id, current.id, older.id])
        #expect(directory.entries[1].name != directory.entries[2].name)
        #expect(directory.entries.last?.name == "Studio")
        #expect(AccountDeviceDirectory.prepare([revoked], current: nil, preferred: nil).deviceCount == 0)
    }

    @Test func activeRouteMatchesOnlyTheVerifiedRegistration() throws {
        let id = UUID()
        let json = """
        {"id":"\(id)","kind":"mac","displayName":"Mac","publicKeyAlgorithm":"X25519",
         "publicKey":"key","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0}
        """
        let mac = try JSONDecoder().decode(CloudDevice.self, from: Data(json.utf8))
        let directory = AccountDeviceDirectory.prepare([mac], current: nil, preferred: id)
        let lan = AccountHostPresentation(name: "Mac", registrationID: id, route: .lan, state: .online)
        let other = AccountHostPresentation(name: "Mac", registrationID: UUID(), route: .cloud, state: .online)
        let paused = AccountHostPresentation(name: "Mac", registrationID: id, route: nil, state: .offline)
        #expect(directory.includes(lan) && !directory.includes(other))
        #expect(!AccountDeviceDirectory.empty.includes(lan))
        #expect(directory.entries[0].id == lan.connectedID && lan.status == "当前连接 · 局域网")
        #expect(paused.connectedID == nil)
        #expect(AccountDirectoryState.unavailable.message(hasRecords: true)?.contains("上次") == true)
        #expect(AccountDirectoryState.ready.message(hasRecords: false) != nil)
        #expect(AccountDirectoryState.ready.message(hasRecords: true) == nil)
    }

    @Test func hostSignaturesSupportGuestRecoveryAndAuthorizedViews() {
        _ = AccountIdentityLabel(signedIn: false, style: .phoneWorkbench)
        _ = AccountIdentityLabel(signedIn: true, style: .desktopWorkbench, needsLogin: true)
        _ = AccountIdentityLabel(signedIn: false, style: .settings)
        _ = GlobalDeviceSelector(devices: devices, selection: .constant(["local"]), diameter: 46, refresh: {}, manageDevices: {})
        _ = CorptieAccountView(signedIn: true, busy: false, directory: .empty,
            signIn: {}, signOut: {}, manageDevices: {})
        _ = CorptieAccountView(signedIn: false, busy: true, directory: .empty,
            host: .init(name: "Office", registrationID: nil, route: .lan, state: .online),
            signIn: {}, signOut: {}, manageDevices: {}, notice: "重试", retry: {})
    }
}
