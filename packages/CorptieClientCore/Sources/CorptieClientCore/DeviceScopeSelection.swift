import Foundation

/// A local visibility preference. It never chooses a transport or changes access.
public struct DeviceScopeSelection: Equatable, Sendable {
    public private(set) var ids: Set<String>?

    public init(ids: Set<String>? = nil) {
        guard let ids else { return }
        let selected = ids.filter { !$0.isEmpty }
        self.ids = selected.isEmpty ? nil : selected
    }

    public func includes(_ id: String) -> Bool {
        ids?.contains(id) ?? true
    }

    /// Pass the complete directory, including the local device, not search
    /// results or the subset currently online. A pending directory cannot
    /// invalidate restored IDs. Explicitly selecting none always means all.
    public mutating func select(_ requested: Set<String>?, available: Set<String>) {
        guard let requested, !requested.isEmpty else {
            ids = nil
            return
        }
        guard !available.isEmpty else { return }
        let selected = requested.intersection(available)
        ids = selected.isEmpty || selected == available ? nil : selected
    }

    public static func load(from defaults: UserDefaults, key: String) -> Self {
        Self(ids: defaults.stringArray(forKey: key).map { Set($0) })
    }

    public func save(to defaults: UserDefaults, key: String) {
        if let ids { defaults.set(ids.sorted(), forKey: key) }
        else { defaults.removeObject(forKey: key) }
    }
}
