import Foundation

/// Shares only concurrent reads. The owning API or authenticated transport supplies the scope.
actor ClientSharedRead<Key: Hashable & Sendable, Value: Sendable> {
    private var pending: [Key: Task<Value, Error>] = [:]

    func value(for key: Key, load: @escaping @Sendable () async throws -> Value) async throws -> Value {
        try Task.checkCancellation()
        let task: Task<Value, Error>
        if let existing = pending[key] {
            task = existing
        } else {
            task = Task {
                defer { pending[key] = nil }
                return try await load()
            }
            pending[key] = task
        }
        let value = try await task.value
        try Task.checkCancellation()
        return value
    }
}
