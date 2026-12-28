import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMobileState

@MainActor
struct PadPairingTests {
    private func mac(_ id: UUID) throws -> CloudDevice {
        try JSONDecoder().decode(CloudDevice.self, from: Data("""
        {"id":"\(id.uuidString)","kind":"mac","relay":{"host":"account","client":["approval"]},"displayName":"Mac mini","publicKeyAlgorithm":"X25519",
         "publicKey":"fixture","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0}
        """.utf8))
    }

    @Test func firstUseAndEmptyAccountHaveDifferentActions() throws {
        let hosts = PadPairedHosts(defaults: try #require(UserDefaults(suiteName: UUID().uuidString)))
        let item = try mac(UUID())
        let loggedOut = PadPairingDirectory(signedIn: false, macs: [item], hosts: hosts, last: .cloud(item.id))
        #expect(loggedOut.page(showList: false) == .welcome)
        #expect(loggedOut.selection(nil) == nil)
        let empty = PadPairingDirectory(signedIn: true, macs: [], hosts: hosts, last: nil)
        #expect(empty.page(showList: false) == .empty)
    }

    @Test func duplicateNamesKeepDistinctTargetsAndNeverSubstituteARecordForReconnect() throws {
        let defaults = try #require(UserDefaults(suiteName: UUID().uuidString))
        let hosts = PadPairedHosts(defaults: defaults)
        let first = try mac(UUID()), last = try mac(UUID())
        let connection = PadConnection(cloudTargetMacID: last.id, defaults: defaults)
        connection.connected = true
        connection.disconnect()
        #expect(connection.disconnectedHost == .cloud(last.id))
        let list = PadPairingDirectory(signedIn: true, macs: [first, last], hosts: hosts,
                                       last: connection.disconnectedHost)
        #expect(list.page(showList: false) == .reconnect(.cloud(last.id)))
        #expect(list.page(showList: true) == .hosts)
        #expect(list.selection(nil)?.id == .cloud(last.id))
        #expect(list.selection(.cloud(first.id))?.id == .cloud(first.id))
        #expect(list.host(.cloud(first.id))?.detail.contains(String(first.id.uuidString.prefix(8))) == true)
        let removed = PadPairingDirectory(signedIn: true, macs: [first], hosts: hosts, last: .cloud(last.id))
        #expect(removed.page(showList: false) == .hosts)
        #expect(removed.host(.cloud(last.id)) == nil)
        connection.connected = true
        #expect(connection.disconnectedHost == nil)
    }

    @Test func pairingRemainsAvailableWithoutCloudAndUsesTheSavedAddress() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let hosts = PadPairedHosts(defaults: defaults)
        let id = UUID()
        hosts.remember(id: id.uuidString, address: "https://mac.local:8443")
        let connection = PadConnection(defaults: defaults)
        connection.serverID = id.uuidString
        connection.connected = true
        connection.disconnect()
        #expect(connection.manuallyDisconnected)
        let list = PadPairingDirectory(signedIn: false, macs: [], hosts: hosts, last: connection.disconnectedHost)
        #expect(list.page(showList: false) == .reconnect(.lan(id.uuidString)))
        #expect(list.selection(nil)?.detail == "mac.local:8443")
        #expect(list.host(.cloud(id)) == nil)
        let missing = PadPairingDirectory(signedIn: true, macs: [], hosts: hosts, last: .cloud(id))
        #expect(missing.page(showList: false) == .hosts)
        hosts.remember(id: id.uuidString, address: "https://another.local")
        #expect(list.host(.lan(id.uuidString))?.detail == "another.local")
    }

    @Test func manualPairingValidatesBeforeSwitchingAndCancelRestoresPriorHost() throws {
        let connection = PadConnection()
        connection.address = "https://paired.local"
        connection.serverID = "saved"
        connection.hasSavedPairing = true
        var form = PadManualPairing(address: "http://host.local", serverID: "new",
                                    pairingID: "  ", secret: "invite")
        #expect(!form.isComplete)
        form.pairingID = "pair"
        #expect(throws: (any Error).self) { try connection.applyManualPairing(form) }
        #expect(connection.address == "https://paired.local")
        #expect(connection.serverID == "saved")
        form.address = " https://host.local:8443 "
        try connection.applyManualPairing(form)
        #expect(connection.serverID == "new")
        #expect(!connection.hasSavedPairing)
        connection.claim = try JSONDecoder().decode(DevicePairingClaim.self, from: Data(
            #"{"pairingId":"pair","exchangeSecret":"fixture","status":"pending","expiresAt":100000}"#.utf8))
        #expect(throws: (any Error).self) { try connection.applyManualPairing(form) }
        connection.cancelPairing()
        #expect(connection.claim == nil && connection.secret.isEmpty && connection.pairingID.isEmpty)
        #expect(connection.serverID == "saved" && connection.address == "https://paired.local")
        #expect(connection.hasSavedPairing)
    }

    @Test func sidebarRequiresSpaceAndTabletLayout() {
        #expect(PadPairingDirectory.usesSidebar(isPad: true, regularWidth: true, width: 1194, accessibilitySize: false))
        #expect(!PadPairingDirectory.usesSidebar(isPad: false, regularWidth: true, width: 844, accessibilitySize: false))
        #expect(!PadPairingDirectory.usesSidebar(isPad: true, regularWidth: false, width: 500, accessibilitySize: false))
        #expect(!PadPairingDirectory.usesSidebar(isPad: true, regularWidth: true, width: 740, accessibilitySize: false))
        #expect(!PadPairingDirectory.usesSidebar(isPad: true, regularWidth: true, width: 1194, accessibilitySize: true))
    }
}
