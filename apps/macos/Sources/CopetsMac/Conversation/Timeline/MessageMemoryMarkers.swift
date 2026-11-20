import Foundation
import Observation

struct MessageMemorySource: Equatable, Hashable, Sendable {
    let sessionID: String
    let itemID: String
}

struct MessageMemoryMarker: Decodable, Equatable, Sendable {
    let itemId: String
    let count: Int
    let nextExpiry: String?
}

struct MessageMemoryMarkersResponse: Decodable, Sendable {
    let markers: [MessageMemoryMarker]
    let missingItemIds: [String]
}

struct MessageMemorySourcesChanged: Decodable {
    let sessionId: String
    let itemIds: [String]
}

extension Notification.Name {
    static let messageMemorySourcesChanged = Notification.Name("messageMemorySourcesChanged")
    static let messageMemorySourcesNeedRefresh = Notification.Name("messageMemorySourcesNeedRefresh")
}

struct MessageMemoryMarkerReader: Sendable {
    let baseURL: URL
    var session: URLSession = .shared

    func fetch(sessionID: String, itemIDs: [String]) async throws -> MessageMemoryMarkersResponse {
        struct Body: Encodable { let itemIds: [String] }
        let url = baseURL.appending(path: "sessions").appending(component: sessionID)
            .appending(path: "message-memory-markers")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Body(itemIds: itemIDs))
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
        return try JSONDecoder().decode(MessageMemoryMarkersResponse.self, from: data)
    }
}

/// One request queue and one expiry wake for the displayed window of a Session.
@MainActor @Observable
final class MessageMemoryMarkerStore {
    typealias Fetch = @Sendable (String, [String]) async throws -> MessageMemoryMarkersResponse

    private(set) var counts: [String: Int] = [:]
    @ObservationIgnored private var sessionID: String?
    @ObservationIgnored private var active = false
    @ObservationIgnored private var online = false
    @ObservationIgnored private var wanted: Set<String> = []
    @ObservationIgnored private var pending: Set<String> = []
    @ObservationIgnored private var expiries: [String: Date] = [:]
    @ObservationIgnored private var worker: Task<Void, Never>?
    @ObservationIgnored private var expiryWake: Task<Void, Never>?
    private let fetch: Fetch

    init(fetch: @escaping Fetch = { sessionID, itemIDs in
        try await MessageMemoryMarkerReader(baseURL: CorptieAppEnvironment.backendBaseURL)
            .fetch(sessionID: sessionID, itemIDs: itemIDs)
    }) {
        self.fetch = fetch
    }

    func counts(for sessionID: String) -> [String: Int] {
        let counts = self.counts
        return self.sessionID == sessionID ? counts : [:]
    }

    func reconcile(sessionID: String, itemIDs: Set<String>, active: Bool, online: Bool) {
        let switched = self.sessionID != sessionID
        let shouldRefresh = switched || (!self.active && active) || (!self.online && online)
        if switched {
            stopWork()
            wanted.removeAll()
            pending.removeAll()
            expiries.removeAll()
            if !counts.isEmpty { counts.removeAll() }
        }
        self.sessionID = sessionID
        self.active = active
        self.online = online
        let windowChanged = itemIDs != wanted
        if windowChanged {
            pending.formIntersection(itemIDs)
            pending.formUnion(itemIDs.subtracting(wanted))
            wanted = itemIDs
            let retained = counts.filter { itemIDs.contains($0.key) }
            if retained != counts { counts = retained }
            expiries = expiries.filter { itemIDs.contains($0.key) }
        }
        if shouldRefresh { pending.formUnion(wanted) }
        if active && online {
            startWork()
            if shouldRefresh || windowChanged { scheduleExpiry() }
        } else {
            stopWork()
        }
    }

    func deactivate() {
        active = false
        stopWork()
    }

    func invalidate(sessionID: String? = nil, itemIDs: [String]? = nil) {
        guard sessionID == nil || sessionID == self.sessionID else { return }
        pending.formUnion(itemIDs.map { wanted.intersection($0) } ?? wanted)
        startWork()
    }

    private func stopWork() {
        worker?.cancel()
        worker = nil
        expiryWake?.cancel()
        expiryWake = nil
    }

    private func startWork() {
        guard active, online, let sessionID, worker == nil, !pending.isEmpty else { return }
        worker = Task { [weak self] in
            await self?.drain(sessionID: sessionID)
        }
    }

    private func drain(sessionID: String) async {
        defer { if !Task.isCancelled { worker = nil } }
        while !Task.isCancelled, !pending.isEmpty {
            let ids = Array(pending.prefix(100))
            pending.subtract(ids)
            do {
                let response = try await fetch(sessionID, ids)
                try Task.checkCancellation()
                // An event arriving in flight requeues its IDs and supersedes this response.
                let current = Set(ids).intersection(wanted).subtracting(pending)
                let missing = Set(response.missingItemIds)
                let markers = Dictionary(response.markers.map { ($0.itemId, $0) }, uniquingKeysWith: { _, last in last })
                var updated = counts
                let now = Date()
                for id in current {
                    expiries[id] = nil
                    let marker = missing.contains(id) ? nil : markers[id]
                    updated[id] = marker.flatMap { $0.count > 0 ? $0.count : nil }
                    if let expiry = marker?.nextExpiry.flatMap(ISO8601DateFormatter.corptieThreadItemDate(from:)) {
                        expiries[id] = max(expiry, now.addingTimeInterval(1))
                    }
                }
                if updated != counts { counts = updated }
                scheduleExpiry()
            } catch {
                guard !Task.isCancelled else { return }
                pending.formUnion(wanted.intersection(ids))
                try? await Task.sleep(for: .seconds(5))
            }
        }
    }

    private func scheduleExpiry() {
        expiryWake?.cancel()
        expiryWake = nil
        guard active, online, let next = expiries.values.min() else { return }
        expiryWake = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow)))
                try Task.checkCancellation()
                guard let self else { return }
                let now = Date()
                let expired = expiries.filter { $0.value <= now }.keys
                for id in expired { expiries[id] = nil }
                invalidate(itemIDs: Array(expired))
                scheduleExpiry()
            } catch { }
        }
    }
}
