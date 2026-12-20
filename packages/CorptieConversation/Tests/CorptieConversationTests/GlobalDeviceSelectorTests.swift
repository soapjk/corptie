import CorptieClientCore
import Foundation
import SwiftUI
import Testing
@testable import CorptieConversation

@MainActor
struct GlobalDeviceSelectorTests {
    private let devices = [
        GlobalDeviceOption(id: "local", name: "Mac"),
        GlobalDeviceOption(id: "a", name: "Build", symbol: "server.rack", detail: "SSH"),
        GlobalDeviceOption(id: "b", name: "Build", symbol: "network", detail: "需手动连接"),
        GlobalDeviceOption(id: "c", name: String(repeating: "Remote", count: 40))
    ]

    @Test func searchOnlyFiltersDisplayedRowsAndNamesNeedNotBeUnique() {
        #expect(GlobalDeviceOption.matching(" build ", in: devices).map(\.id) == ["a", "b"])
        #expect(GlobalDeviceOption.matching("连接", in: devices).map(\.id) == ["b"])
        #expect(GlobalDeviceOption.matching("", in: devices) == devices)
        #expect(GlobalDeviceOption.matching("missing", in: devices).isEmpty)
        let selected = GlobalDeviceSelector.toggling("b", in: nil, devices: devices)
        #expect(selected == ["local", "a", "c"])
        #expect(GlobalDeviceSelector.toggling("b", in: selected, devices: devices) == nil)
        #expect(GlobalDeviceSelector.toggling("c", in: ["c"], devices: devices) == nil)
        #expect(GlobalDeviceSelector.toggling("a", in: ["b", "offline"], devices: devices) == ["a", "b", "offline"])
        #expect(GlobalDeviceSelector.preview(devices, selection: nil).isEmpty)
        #expect(GlobalDeviceSelector.preview(devices, selection: ["b", "c"]).map(\.id) == ["b", "c"])
        #expect(GlobalDeviceSelector.preview([], selection: ["offline"]).isEmpty)
    }

    @Test func bothButtonSizesAreStableAcrossCountsAndAppearances() throws {
        for options in [[], Array(devices.prefix(1)), devices] {
            for scheme in [ColorScheme.light, .dark] {
                for diameter: CGFloat in [46, 60] {
                    let ids = options.isEmpty ? nil : Set(options.map(\.id))
                    let button = GlobalDeviceSelector(devices: options, selection: .constant(ids), diameter: diameter)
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
        #expect(AccountIdentityLabel.maskedEmail(" linmu@example.com ") == "lin•••@example.com")
        #expect(AccountIdentityLabel.maskedEmail("a@example.com") == "•••@example.com")
        #expect(AccountIdentityLabel.maskedEmail("a@@example.com") == nil)
        #expect(AccountIdentityLabel.maskedEmail(nil) == nil)
    }

    @Test func accountOverviewPrioritizesTheCurrentAndConnectedDevicesOnlyOnce() throws {
        let devices = try (1...5).map { index in
            let json = """
            {"id":"00000000-0000-0000-0000-00000000000\(index)","kind":"mac","displayName":"Mac \(index)",
             "publicKeyAlgorithm":"X25519","publicKey":"key","authEpoch":1,
             "createdAt":0,"updatedAt":0,"lastSeenAt":0}
            """
            return try JSONDecoder().decode(CloudDevice.self, from: Data(json.utf8))
        }
        let directory = AccountDeviceDirectory.prepare(devices, current: devices[4].id, preferred: devices[3].id)
        #expect(directory.preview.map(\.primary) == [devices[4], devices[3], devices[0]])
        #expect(directory.groups.prefix(3).map(\.id) == directory.preview.map(\.id))
        let same = AccountDeviceDirectory.prepare(devices, current: devices[1].id, preferred: devices[1].id)
        #expect(same.preview.map(\.primary) == [devices[1], devices[0], devices[2]])
        #expect(AccountDeviceDirectory.empty.preview.isEmpty)
    }

    @Test func sameNameIsOneDisplayGroupButEachLiveAuthorizationStaysAddressable() throws {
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
        let groups = CloudRegistrationGroup.groups(devices, current: current.id, connected: nil)
        #expect(groups.map(\.primary) == [current, phone, studio])
        #expect(groups[0].registrations == [current, older])
        #expect(groups[0].status(current: current.id, connected: nil) == "本机 · 2 条同名登记")
        #expect(groups[1].registrations == [phone])
        let directory = AccountDeviceDirectory.prepare(devices, current: phone.id, preferred: current.id)
        #expect(directory.registrationCount == 4)
        #expect(directory.groups.count == 3)
        #expect(directory.preview.map(\.id) == [phone.id, current.id, studio.id])
        #expect(directory.groups[1].registrations == [current, older])
        let remote = CloudRegistrationGroup.groups(devices, current: phone.id, connected: current.id)
        #expect(remote[0].registrations == [current, older])
        #expect(remote[0].status(current: phone.id, connected: current.id) == "当前连接 · 2 条同名登记")
        #expect(CloudRegistrationGroup.groups([revoked], current: nil, connected: nil).isEmpty)
        let retained = CloudRegistrationGroup.groups([revoked, current], current: nil, connected: nil)
        #expect(retained.first?.registrations == [current])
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
        #expect(directory.groups[0].status(current: nil, connected: lan.connectedID, route: lan.route) == "当前连接 · 局域网")
        #expect(paused.connectedID == nil)
        #expect(AccountDirectoryState.unavailable.message(hasRecords: true)?.contains("上次") == true)
        #expect(AccountDirectoryState.ready.message(hasRecords: false) != nil)
        #expect(AccountDirectoryState.ready.message(hasRecords: true) == nil)
    }

    @Test func hostSignaturesSupportGuestRecoveryAndAuthorizedViews() {
        _ = AccountIdentityLabel(signedIn: false, style: .phoneWorkbench)
        _ = AccountIdentityLabel(signedIn: true, style: .desktopWorkbench, needsLogin: true)
        _ = AccountIdentityLabel(signedIn: false, style: .settings)
        _ = GlobalDeviceSelector(devices: devices, selection: .constant(["local"]), diameter: 46, refresh: {})
        _ = CorptieAccountView(signedIn: true, busy: false, directory: .empty,
            signIn: {}, signOut: {}, manageDevices: {})
        _ = CorptieAccountView(signedIn: false, busy: true, directory: .empty,
            host: .init(name: "Office", registrationID: nil, route: .lan, state: .online),
            signIn: {}, signOut: {}, manageDevices: {}, notice: "重试", retry: {})
    }
}
