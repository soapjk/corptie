import AppKit
import Combine
import Testing
@testable import CorptieMac

private final class MessageMemoryMarkerURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let body = request.httpBody ?? request.httpBodyStream.flatMap { stream -> Data? in
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 256)
            var data = Data()
            while true {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { return count == 0 ? data : nil }
                data.append(contentsOf: buffer.prefix(count))
            }
        }
        let object = body.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: [String]]
        let path = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.percentEncodedPath
        let good = request.httpMethod == "POST" && path?.removingPercentEncoding == "/sessions/session:a/b/message-memory-markers"
            && path?.contains("%2F") == true
            && object == ["itemIds": ["original:/1", "missing"]]
        let response = HTTPURLResponse(url: request.url!, statusCode: good ? 200 : 400,
            httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"markers":[{"itemId":"original:/1","count":2,"nextExpiry":"2030-01-01T00:00:00Z"}],"missingItemIds":["missing"]}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

private actor ExpiringMarkerRequests {
    private var initial = true

    func fetch() -> MessageMemoryMarkersResponse {
        guard initial else { return .init(markers: [], missingItemIds: []) }
        initial = false
        return .init(markers: [.init(itemId: "source", count: 1, nextExpiry: "2026-01-01T00:00:00Z")],
                     missingItemIds: [])
    }
}

private actor MarkerRequests {
    private(set) var ids: [Set<String>] = []
    private var firstResponse: CheckedContinuation<MessageMemoryMarkersResponse, Never>?

    func fetch(_ sessionID: String, _ itemIDs: [String]) async -> MessageMemoryMarkersResponse {
        ids.append(Set(itemIDs))
        if ids.count == 1 {
            return await withCheckedContinuation { firstResponse = $0 }
        }
        if ids.count == 2 {
            return .init(markers: [.init(itemId: "original", count: 2, nextExpiry: nil)], missingItemIds: [])
        }
        return .init(markers: [], missingItemIds: itemIDs)
    }

    func releaseFirstResponse() {
        firstResponse?.resume(returning: .init(markers: [.init(itemId: "original", count: 1, nextExpiry: nil)],
                                              missingItemIds: []))
        firstResponse = nil
    }
}

@MainActor
struct MessageMemoryMarkerTests {
    @Test func requestUsesRawIDsAndDecodesMissingAndExpiry() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MessageMemoryMarkerURLProtocol.self]
        let reader = MessageMemoryMarkerReader(baseURL: URL(string: "http://markers.test")!,
            session: URLSession(configuration: configuration))
        let response = try await reader.fetch(sessionID: "session:a/b", itemIDs: ["original:/1", "missing"])
        #expect(response.markers == [.init(itemId: "original:/1", count: 2, nextExpiry: "2030-01-01T00:00:00Z")])
        #expect(response.missingItemIds == ["missing"])
    }

    @Test func eventSupersedesInFlightSnapshotAndPaginationRequestsOnlyNewIDs() async throws {
        let requests = MarkerRequests()
        let store = MessageMemoryMarkerStore { await requests.fetch($0, $1) }
        defer { store.deactivate() }
        store.reconcile(sessionID: "s", itemIDs: ["original"], active: true, online: true)
        try await waitUntil { await requests.ids.count == 1 }
        store.invalidate(sessionID: "s", itemIDs: ["original", "not-loaded"])
        await requests.releaseFirstResponse()
        try await waitUntil { store.counts == ["original": 2] }
        store.reconcile(sessionID: "s", itemIDs: ["original", "older"], active: true, online: true)
        try await waitUntil { await requests.ids.count == 3 }
        #expect(await requests.ids == [["original"], ["original"], ["older"]])
        #expect(store.counts == ["original": 2])
        store.invalidate(sessionID: "other", itemIDs: ["original"])
        store.invalidate(sessionID: "s", itemIDs: ["original"])
        try await waitUntil { store.counts.isEmpty }
        #expect(await requests.ids.last == ["original"])
    }

    @Test func expiryRefreshesWithoutAnotherEvent() async throws {
        let requests = ExpiringMarkerRequests()
        let store = MessageMemoryMarkerStore { _, _ in await requests.fetch() }
        defer { store.deactivate() }
        store.reconcile(sessionID: "session", itemIDs: ["source"], active: true, online: true)
        try await waitUntil { store.counts == ["source": 1] }
        try await waitUntil { store.counts.isEmpty }
    }

    @Test func mergedRowsKeepEachOriginalSourceAndBothRenderersUseTheOriginalID() throws {
        func item(_ id: String, type: String) -> CodexThreadItem {
            .init(id: id, turnId: "turn", turnStatus: "complete", type: type,
                title: type, text: "Example", options: nil, status: nil, createdAt: nil)
        }
        let builder = ConversationNativeRowBuilder(sessionTitle: nil, workingDirectory: nil,
            allowsFork: false, forkUnavailableReason: nil, imageURL: { _ in nil })
        let first = item("one", type: "agentMessage")
        let second = item("two", type: "agentMessage")
        let merged = builder.nativeAppKitRow(.init(kind: .message(first), mediaItems: [first, second]), expandedTurnIds: [])
        #expect(merged.id == "message:one")
        #expect(merged.memorySourceItemIDs == ["one", "two"])
        #expect(MacSharedMessageTextCard.supports(merged))

        for (role, type) in [(AppKitChatTimelineRow.NativeStyle.user, "userMessage"), (.agent, "agentMessage")] {
            var row = builder.nativeAppKitRow(.init(kind: .message(item("source", type: type))), expandedTurnIds: [])
            row.showsReplyActions = role == .agent
            #expect(row.nativeStyle == role)
            #expect(row.memorySourceItemIDs == ["source"])
            let hosted = AppKitSharedMessageTextCell(identifier: .init("hosted-marker"))
            hosted.setContent(row, availableWidth: 450, onToggleExpansion: { _ in })
            row.memoryMarkers = [.init(itemID: "source", count: 2)]
            #expect(MacSharedMessageTextCard.supports(row))
            #expect(!hosted.updateLayoutIfContentUnchanged(row, availableWidth: 450))
            hosted.setContent(row, availableWidth: 450, onToggleExpansion: { _ in })
            #expect(hosted.updateLayoutIfContentUnchanged(row, availableWidth: 450))

            let cell = AppKitChatNativeTextCell(identifier: .init("marker"))
            var target: String?
            cell.setContent(row, availableWidth: 450, onToggleExpansion: { _ in }, onAction: { action in
                if case .openMessageMemories(let id) = action.kind { target = id }
            })
            let button = try #require(markerButton(in: cell))
            if role == .agent {
                var ancestor = button.superview
                while let view = ancestor, !(view is ReplyActionBar) { ancestor = view.superview }
                #expect(ancestor != nil)
                #expect(!row.needsMemoryInset)
            } else { #expect(row.needsMemoryInset) }
            #expect(button.image != nil)
            #expect(button.imagePosition == .imageOnly)
            button.performClick(nil)
            #expect(target == "source")
            let initialConfigurations = cell.contentConfigurationCount
            row.memoryMarkers = []
            cell.setContent(row, availableWidth: 450, onToggleExpansion: { _ in })
            #expect(button.isHidden)
            #expect(cell.contentConfigurationCount == initialConfigurations)
        }
    }

    @Test func backendRoutesSourceEventWithExactIDs() async {
        let router = BackendEventRouter(ports: .init(channelMessage: { _ in }, loadSettings: {},
            syncNewSessionDefaults: {}, loadProviders: {}, reconcileTimelineRevisions: {}, loadAutomations: {},
            selectedSession: { nil }, loadScheduledTasks: { _ in }, scheduleTimelineSync: { _, _ in },
            timelineRevision: { _, _ in }, repositoryStatus: { _ in }, terminalAutomation: { _ in },
            automationRefresh: { _ in }, workspaceSwitched: { _ in }, workspaceSwitchFailed: { _ in },
            usageEvent: { _ in }, inventoryEvent: { _ in }, sessionCleared: { _ in }))
        var received: MessageMemorySourcesChanged?
        let observation = NotificationCenter.default.publisher(for: .messageMemorySourcesChanged).sink {
            received = $0.object as? MessageMemorySourcesChanged
        }
        defer { observation.cancel() }
        await router.handle("MessageMemorySourcesChanged", data: #"{"payload":{"sessionId":"session:a","itemIds":["raw:one","raw:two"]}}"#)
        #expect(received?.sessionId == "session:a")
        #expect(received?.itemIds == ["raw:one", "raw:two"])
    }

    private func markerButton(in view: NSView) -> NSButton? {
        if let button = view as? NSButton, button.identifier?.rawValue == "chat.timeline.memory-marker" {
            return button
        }
        return view.subviews.lazy.compactMap { markerButton(in: $0) }.first
    }

    private func waitUntil(_ predicate: @MainActor () async -> Bool) async throws {
        for _ in 0..<250 {
            if await predicate() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        Issue.record("Marker request did not finish")
        throw URLError(.timedOut)
    }
}
