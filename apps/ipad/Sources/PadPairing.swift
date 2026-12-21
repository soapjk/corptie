import Foundation
import CorptieClientCore

/// A route identifies a specific registration or LAN pairing. Names and short codes are display only.
enum PadPairingTarget: Hashable {
    case cloud(UUID)
    case lan(String)
}

enum PadPairingHost: Identifiable {
    case cloud(CloudDevice)
    case lan(id: String, address: String, icon: DeviceIcon)

    var id: PadPairingTarget {
        switch self {
        case .cloud(let device): .cloud(device.id)
        case .lan(let id, _, _): .lan(id)
        }
    }

    var icon: DeviceIcon {
        switch self {
        case .cloud(let device): device.deviceIcon ?? .mac
        case .lan(_, _, let icon): icon
        }
    }

    var name: String {
        switch self {
        case .cloud(let device): device.displayName
        case .lan: PadManagedDevice.displayName(nil, icon: icon)
        }
    }

    var detail: String {
        switch self {
        case .cloud(let device):
            let date = device.createdAt.formatted(.dateTime.month(.twoDigits).day(.twoDigits))
            return String(format: PadL10n("%@ 登记 · %@"), date, String(device.id.uuidString.prefix(8)))
        case .lan(_, let address, _):
            return Self.authority(address)
        }
    }

    static func authority(_ address: String) -> String {
        guard let url = URL(string: address), let host = url.host else { return address }
        return host + (url.port.map { ":\($0)" } ?? "")
    }
}

@MainActor
struct PadPairingDirectory {
    enum Page: Equatable {
        case welcome, empty, hosts, reconnect(PadPairingTarget)
    }

    let signedIn: Bool
    let macs: [CloudDevice]
    let hosts: PadPairedHosts
    let last: PadPairingTarget?

    static func usesSidebar(isPad: Bool, regularWidth: Bool, width: CGFloat, accessibilitySize: Bool) -> Bool {
        isPad && regularWidth && width >= 760 && !accessibilitySize
    }

    init(signedIn: Bool, macs: [CloudDevice], hosts: PadPairedHosts, last: PadPairingTarget?) {
        self.signedIn = signedIn
        self.macs = signedIn ? macs : []
        self.hosts = hosts
        self.last = last
    }

    func host(_ target: PadPairingTarget?) -> PadPairingHost? {
        switch target {
        case .cloud(let id):
            return macs.first(where: { $0.id == id }).map(PadPairingHost.cloud)
        case .lan(let id):
            guard let address = hosts.addresses[id] else { return nil }
            return .lan(id: id, address: address, icon: hosts.icon(for: id) ?? .computer)
        case nil:
            return nil
        }
    }

    func page(showList: Bool) -> Page {
        if macs.isEmpty && hosts.addresses.isEmpty { return signedIn ? .empty : .welcome }
        if !showList, let last, host(last) != nil { return .reconnect(last) }
        return .hosts
    }

    func selection(_ selected: PadPairingTarget?) -> PadPairingHost? {
        host(selected) ?? host(last) ?? macs.first.map(PadPairingHost.cloud)
            ?? host(hosts.addresses.keys.min().map(PadPairingTarget.lan))
    }
}

/// Keep incomplete edits out of the transport's address and credential scope.
struct PadManualPairing {
    var address = ""
    var serverID = ""
    var pairingID = ""
    var secret = ""

    var isComplete: Bool {
        [address, serverID, pairingID, secret].allSatisfy {
            !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }
}
