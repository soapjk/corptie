import Foundation
import Observation

/// Revision changes with membership. Generation only changes on a manual
/// switch, so an old Resume cannot release a newer pause from another client.
public struct ClientMessageQueueSummary: Codable, Equatable, Sendable {
    public let schemaVersion: Int
    public let revision: Int
    public let generation: Int
    public let count: Int
    public let paused: Bool
    public var isVisible: Bool { paused || count > 0 }

    func validated() throws -> Self {
        guard schemaVersion == 1, count >= 0, revision >= 0, generation >= 0, generation <= revision
        else { throw ClientConnectionError.invalidResponse }
        return self
    }
}

public struct ClientQueuedMessage: Decodable, Equatable, Sendable, Identifiable {
    public let taskId: String
    public let text: String
    public let createdAt: String
    public let imageCount: Int
    public var id: String { taskId }
}

public struct ClientMessageQueuePage: Decodable, Sendable {
    public let summary: ClientMessageQueueSummary
    public let items: [ClientQueuedMessage]
    public let next: String?

    private enum CodingKeys: CodingKey { case items, next }

    public init(from decoder: Decoder) throws {
        summary = try ClientMessageQueueSummary(from: decoder).validated()
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        items = try fields.decode([ClientQueuedMessage].self, forKey: .items)
        next = try fields.decodeIfPresent(String.self, forKey: .next)
        guard items.count <= min(40, summary.count), Set(items.map(\.id)).count == items.count,
              items.allSatisfy({ !$0.id.isEmpty && $0.id.utf8.count <= 512 && (0...8).contains($0.imageCount) }),
              next == nil || next == items.last?.id else { throw ClientConnectionError.invalidResponse }
    }
}

/// Separate observation keeps queue-only updates out of the timeline view.
@Observable @MainActor
public final class ClientMessageQueueState {
    public let sessionID: String
    public private(set) var summary: ClientMessageQueueSummary?
    public private(set) var live = false

    public init(sessionID: String) { self.sessionID = sessionID }

    public func receive(_ update: SessionViewUpdate) {
        guard update.sessionID == sessionID else { return }
        if update.status == .removed || update.status == .authenticationRequired {
            clear()
            return
        }
        if live != (update.status == .live) { live = update.status == .live }
        if let value = update.messageQueue { accept(value) }
    }

    public func accept(_ value: ClientMessageQueueSummary) {
        if value.revision > (summary?.revision ?? -1) { summary = value }
    }

    public func clear() {
        live = false
        summary = nil
    }
}
