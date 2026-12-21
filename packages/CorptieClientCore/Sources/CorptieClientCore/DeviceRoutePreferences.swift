import Foundation

/// Local choices only. No credentials. A registration is a routing hint, never
/// authorization to access a host or replay a pending command.
@MainActor
public struct DeviceRoutePreferences {
    private let defaults: UserDefaults
    private let prefix = "corptie.device.routes.v1."

    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    public enum Intent: String, Sendable { case onDemand, automatic, disconnected }

    public func intent(for key: String) -> Intent {
        guard let value = defaults.string(forKey: prefix + "intent." + key) else { return .onDemand }
        return Intent(rawValue: value) ?? .onDemand
    }

    public func set(_ intent: Intent, for key: String) {
        guard !key.isEmpty else { return }
        defaults.set(intent.rawValue, forKey: prefix + "intent." + key)
    }

    public struct Link: Codable, Equatable, Sendable {
        public let registration: UUID
        public let certificate: String
    }

    public func links(for owner: UUID) -> [String: Link] {
        guard let data = defaults.data(forKey: prefix + owner.uuidString) else { return [:] }
        return (try? JSONDecoder().decode([String: Link].self, from: data)) ?? [:]
    }

    public func remember(server: String, registration: UUID, certificate: String, owner: UUID) {
        guard !server.isEmpty, !certificate.isEmpty else { return }
        var current = links(for: owner)
        let link = Link(registration: registration, certificate: certificate)
        guard current[server] != link else { return }
        current = current.filter { $0.value.registration != registration }
        current[server] = link
        defaults.set(try? JSONEncoder().encode(current), forKey: prefix + owner.uuidString)
    }

    public func forget(registration: UUID, owner: UUID) {
        let remaining = links(for: owner).filter { $0.value.registration != registration }
        defaults.set(try? JSONEncoder().encode(remaining), forKey: prefix + owner.uuidString)
    }

    public func clear(owner: UUID) { defaults.removeObject(forKey: prefix + owner.uuidString) }
}
