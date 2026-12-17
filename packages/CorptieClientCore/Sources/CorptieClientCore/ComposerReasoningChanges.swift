import Observation

/// A transient choice for the composer. Only the existing configuration
/// adapters write confirmed values into the session and its capabilities.
@MainActor @Observable
public final class ComposerReasoningChanges {
    public struct Target: Hashable, Sendable {
        let sessionID: String
        let provider: String?
        let routingVersion: Int?
        let modelID: String

        public init(sessionID: String, provider: String?, routingVersion: Int?, modelID: String) {
            self.sessionID = sessionID
            self.provider = provider
            self.routingVersion = routingVersion
            self.modelID = modelID
        }
    }

    private struct Choice {
        let level: String
        let apply: @MainActor () async throws -> Void
        let onFailure: @MainActor (Error) -> Void
    }

    private var latest: [Target: Choice] = [:]

    public init() {}

    public var isEmpty: Bool { latest.isEmpty }
    public subscript(target: Target) -> String? { latest[target]?.level }

    /// Publish before returning from mouse-up. A new choice replaces only the
    /// unsent work. Cancelling a request would not undo a write on the host.
    public func select(_ level: String, for target: Target,
                       apply: @escaping @MainActor () async throws -> Void,
                       onFailure: @escaping @MainActor (Error) -> Void) {
        let idle = latest[target] == nil
        latest[target] = Choice(level: level, apply: apply, onFailure: onFailure)
        guard idle else { return }
        Task {
            while let choice = latest[target] {
                do {
                    try await choice.apply()
                } catch {
                    guard let current = latest[target], current.level == choice.level else { continue }
                    latest[target] = nil
                    current.onFailure(error)
                    return
                }
                if latest[target]?.level == choice.level { latest[target] = nil }
            }
        }
    }
}
