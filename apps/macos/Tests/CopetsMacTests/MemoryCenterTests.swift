import AppKit
import SwiftUI
import Testing
import Darwin
@testable import CorptieMac

private final class MemoryCenterURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let components = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!
        let values = Dictionary(uniqueKeysWithValues: (components.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        if components.path == "/memory-extraction-jobs" {
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(#"{"jobs":[{"session_id":"session:a","reason":"turn","state":"queued","attempts":2,"retry_at":"2026-11-02T12:00:00Z","last_error":"BUDGET"}]}"#.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        if request.url?.host == "memory-stress.test" {
            let page = Int(values["cursor"] ?? "0") ?? 0
            let records: [[String: Any]] = (0..<50).map { index in
                ["id": "stress-\(page * 50 + index)", "ownerType": "global", "ownerId": "user:local", "kind": "fact",
                 "sourceType": "user", "promotionStatus": "active", "trustLevel": "trusted",
                 "content": "Stress \(page * 50 + index) " + String(repeating: "合成记忆正文与很长的无空格关键词。", count: index == 49 ? 2000 : 10), "createdAt": "2026-11-02T00:00:00Z"]
            }
            let payload: [String: Any] = ["memories": records, "hasMore": true, "nextCursor": String(page + 1)]
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: payload))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        let query = values["query"] ?? ""
        if query == "failure" || values["sourceItemId"] == "different" {
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 503, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data("{}".utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        let cursor = values["cursor"]
        let id = cursor == nil ? query + "first" : "second"
        let record: [String: Any] = ["id": id, "ownerType": "project", "ownerId": values["ownerId"] ?? "project:a",
            "kind": "fact", "sourceType": "user", "content": "Prepared summary \(id)", "createdAt": "2026-11-02T00:00:00Z"]
        let records = cursor == nil ? [record] : [
            ["id": query + "first", "ownerType": "project", "ownerId": "project:a", "kind": "fact", "sourceType": "user", "content": "Duplicate", "createdAt": "2026-11-02T00:00:00Z"], record]
        let envelope: [String: Any] = ["memories": records, "hasMore": cursor == nil, "nextCursor": cursor == nil ? "next" : NSNull()]
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: envelope))
        client?.urlProtocolDidFinishLoading(self)
    }
}

@Suite(.serialized)
@MainActor
struct MemoryCenterTests {
    private func reader() -> MemoryCenterReader {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MemoryCenterURLProtocol.self]
        return MemoryCenterReader(baseURL: URL(string: "http://memory.test")!, session: URLSession(configuration: configuration))
    }

    @Test func searchAndReviewUseServerFiltersAndPreserveCursor() {
        var query = MemoryCenterQuery(ownerType: "project", ownerID: "project:one")
        query.text = "关键词 & swift"
        query.kind = "fact"
        query.topic = "programming"
        query.reviewOnly = true
        query.includeRevoked = true
        query.sourceType = "user"
        query.trustLevel = "untrusted"
        let values = Dictionary(uniqueKeysWithValues: query.parameters(cursor: "page:two").map { ($0.name, $0.value) })
        #expect(values["query"] == "关键词 & swift")
        #expect(values["ownerId"] == "project:one")
        #expect(values["global"] == nil)
        #expect(values["sourceType"] == "extracted")
        #expect(values["status"] == "candidate")
        #expect(values["trustLevel"] == "untrusted")
        #expect(values["includeRevoked"] == "false")
        #expect(values["cursor"] == "page:two")
    }

    @Test func exactSourceHasNoOwnerRestrictionAndPersistsAcrossPages() async {
        let source = MessageMemorySource(sessionID: "session:a/b", itemID: "original#two")
        let query = MemoryCenterQuery(source: source)
        let values = Dictionary(uniqueKeysWithValues: query.parameters(cursor: "next").map { ($0.name, $0.value) })
        #expect(values["sourceSessionId"] == source.sessionID)
        #expect(values["sourceItemId"] == source.itemID)
        #expect(values["global"] == nil)
        #expect(values["ownerId"] == nil)
        #expect(values["status"] == nil)
        #expect(values["cursor"] == "next")

        let store = MemoryCenterStore(reader: reader())
        await store.load(query)
        await store.load(query, more: true)
        #expect(store.rows.map(\.id) == ["first", "second"])
        var changed = MemoryCenterQuery(source: .init(sessionID: "session:a/b", itemID: "different"))
        changed.text = "old search"
        changed.kind = "preference"
        #expect(Set(changed.parameters().map(\.name)) == ["limit", "sourceSessionId", "sourceItemId"])
        await store.load(changed)
        #expect(store.rows.isEmpty)
        #expect(store.nextCursor == nil)
        #expect(store.loadedQuery == nil)
    }

    @Test func scopedPreferencesRequireASupportedOwnerAndSelectedContexts() {
        #expect(ScopedMemoryPreference.isAvailable(ownerType: "global", kind: "preference"))
        #expect(!ScopedMemoryPreference.isAvailable(ownerType: "global", kind: "fact"))
        #expect(ScopedMemoryPreference.isAvailable(ownerType: "project", kind: "preference"))
        #expect(ScopedMemoryPreference.isAvailable(ownerType: "workerSession", kind: "preference"))
        #expect(ScopedMemoryPreference.deliveryMode(enabled: true, contexts: []) == "on_demand")
        #expect(ScopedMemoryPreference.deliveryMode(enabled: false, contexts: ["development"]) == "on_demand")
        #expect(ScopedMemoryPreference.deliveryMode(enabled: true, contexts: ["development"]) == "applicable_preference")
    }

    @Test func ownerWindowsHaveIndependentPagingAndDuplicateRowsAreDiscarded() async {
        let first = MemoryCenterStore(reader: reader())
        let second = MemoryCenterStore(reader: reader())
        let a = MemoryCenterQuery(ownerType: "project", ownerID: "project:a")
        var b = MemoryCenterQuery(ownerType: "workerSession", ownerID: "session:b")
        b.text = "other"
        await first.load(a)
        await second.load(b)
        await first.load(a, more: true)
        #expect(first.rows.map(\.id) == ["first", "second"])
        #expect(second.rows.map(\.id) == ["otherfirst"])
        #expect(second.nextCursor == "next")
        #expect(first.nextCursor == nil)
    }

    @Test func failedSearchPreservesDataAndDoesNotRelabelItsQuery() async {
        let store = MemoryCenterStore(reader: reader())
        let original = MemoryCenterQuery()
        await store.load(original)
        var failed = original
        failed.text = "failure"
        await store.load(failed)
        #expect(store.rows.map(\.id) == ["first"])
        #expect(store.loadedQuery == original)
        #expect(store.error != nil)
        #expect(!store.isLoading)
        await store.load(failed, more: true)
        #expect(store.rows.count == 1)
        await store.load(original)
        #expect(store.error == nil)
    }

    @Test func cancelledResponseNeverPublishes() async {
        let store = MemoryCenterStore(reader: reader())
        let task = Task { await store.load(MemoryCenterQuery()) }
        task.cancel()
        await task.value
        #expect(store.rows.isEmpty)
        #expect(store.loadedQuery == nil)
        #expect(!store.isLoading)
    }

    @Test func extractionQueueDecodesItsSnakeCaseContract() async throws {
        let jobs = try await reader().jobs()
        #expect(jobs.count == 1)
        #expect(jobs[0].sessionId == "session:a")
        #expect(jobs[0].retryAt == "2026-11-02T12:00:00Z")
        #expect(jobs[0].lastError == "BUDGET")
    }

    @Test func compactAndWideModesUseContentWidth() {
        #expect(!MemoryCenterLayout.showsSidebar(999))
        #expect(MemoryCenterLayout.showsSidebar(1000))
        #expect(!MemoryCenterLayout.showsDetailBesideList(480))
        #expect(!MemoryCenterLayout.showsDetailBesideList(719))
        #expect(MemoryCenterLayout.showsDetailBesideList(720))
    }

    @Test func longListKeepsPagingBoundedAndDrawsAtAllWidths() async throws {
        _ = NSApplication.shared
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MemoryCenterURLProtocol.self]
        let store = MemoryCenterStore(reader: MemoryCenterReader(baseURL: URL(string: "http://memory-stress.test")!, session: URLSession(configuration: configuration)))
        let query = MemoryCenterQuery()
        let began = ContinuousClock.now
        await store.load(query)
        for _ in 0..<9 { await store.load(query, more: true) }
        #expect(store.rows.count == 500)
        let cursor = store.nextCursor
        await store.load(query, more: true)
        #expect(store.rows.count == 500)
        #expect(store.nextCursor == cursor)
        print("MEMORY_PROJECTION_500=\(began.duration(to: .now)) (transport and decoding included)")
        let host = NSHostingView(rootView: MemoryCenterView(store: store))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 700), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        for width: CGFloat in [480, 720, 960, 1200] {
            let start = ContinuousClock.now
            window.setContentSize(NSSize(width: width, height: 700))
            window.layoutIfNeeded()
            host.layoutSubtreeIfNeeded()
            window.displayIfNeeded()
            #expect(host.fittingSize.width <= width + 1)
            print("MEMORY_NATIVE_LAYOUT_AND_DRAW width=\(width) duration=\(start.duration(to: .now)); does not measure WindowServer presentation")
        }
    }

    private struct PaneProbe: NSViewRepresentable {
        let name: String
        func makeNSView(context: Context) -> NSView {
            let view = NSView()
            view.identifier = .init(name)
            return view
        }
        func updateNSView(_ view: NSView, context: Context) { }
    }

    @Test func columnsFillTheViewportEvenWhenTheirContentIsShort() throws {
        func probe(_ view: NSView, _ name: String) -> NSView? {
            if view.identifier?.rawValue == name { return view }
            return view.subviews.lazy.compactMap { probe($0, name) }.first
        }
        for size in [CGSize(width: 1200, height: 900), CGSize(width: 1000, height: 400), CGSize(width: 480, height: 700)] {
            let wide = MemoryCenterLayout.showsSidebar(size.width)
            let host = NSHostingView(rootView: MemoryCenterColumns(showsScope: wide) {
                VStack { Text("Scope"); Spacer(minLength: 0) }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    .background(PaneProbe(name: "scope"))
            } content: {
                Text("Short empty/loading/queue content")
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    .background(PaneProbe(name: "content"))
            })
            host.sizingOptions = []
            host.frame = CGRect(origin: .zero, size: size)
            host.layoutSubtreeIfNeeded()
            let content = try #require(probe(host, "content"))
            let frame = content.convert(content.bounds, to: host)
            #expect(abs(frame.minY) < 1)
            #expect(abs(frame.height - size.height) < 1)
            #expect(abs(frame.maxX - size.width) < 1)
            if wide {
                let scope = try #require(probe(host, "scope"))
                let scopeFrame = scope.convert(scope.bounds, to: host)
                #expect(abs(scopeFrame.minY) < 1)
                #expect(abs(scopeFrame.height - size.height) < 1)
                #expect(abs(scopeFrame.width - 200) < 1)
                #expect(frame.minX >= scopeFrame.maxX)
            } else { #expect(abs(frame.minX) < 1) }
        }
    }

    @Test func nativeLongListScrollPositionAndSelectionSurviveResizing() async throws {
        _ = NSApplication.shared
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MemoryCenterURLProtocol.self]
        let store = MemoryCenterStore(reader: MemoryCenterReader(baseURL: URL(string: "http://memory-stress.test")!, session: URLSession(configuration: configuration)))
        let query = MemoryCenterQuery()
        await store.load(query)
        for _ in 0..<9 { await store.load(query, more: true) }
        let host = NSHostingView(rootView: MemoryCenterView(store: store))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 700), styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        window.layoutIfNeeded()
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(80))
        func tables(_ view: NSView) -> [NSTableView] {
            (view as? NSTableView).map { [$0] } ?? view.subviews.flatMap(tables)
        }
        let table = try #require(tables(host).first { $0.numberOfRows >= 500 })
        let scroll = try #require(table.enclosingScrollView)
        let initialOffset = scroll.contentView.bounds.minY
        if let executable = ProcessInfo.processInfo.environment["CORPTIE_MEMORY_LAYOUT_PROBE"] {
            NSApp.setActivationPolicy(.regular)
            window.center()
            window.makeKeyAndOrderFront(nil)
            window.orderFrontRegardless()
            NSApp.activate(ignoringOtherApps: true)
            try await Task.sleep(for: .milliseconds(300))
            let process = Process()
            process.executableURL = URL(fileURLWithPath: executable)
            process.arguments = [String(Darwin.getpid())]
            print("MEMORY_PROBE_TARGET_PID=\(Darwin.getpid()) PROCESS_INFO_PID=\(ProcessInfo.processInfo.processIdentifier)")
            let pipe = Pipe()
            process.standardOutput = pipe
            process.standardError = pipe
            try process.run()
            let deadline = ContinuousClock.now.advanced(by: .seconds(30))
            while process.isRunning && ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(50))
            }
            if process.isRunning { process.terminate() }
            let output = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            print("MEMORY_SCREEN_PROBE_BEGIN\n\(output)MEMORY_SCREEN_PROBE_END")
            #expect(process.terminationStatus == 0)
        }
        table.scrollRowToVisible(100)
        try await Task.sleep(for: .milliseconds(80))
        host.layoutSubtreeIfNeeded()
        #expect(scroll.contentView.bounds.minY > initialOffset)
        table.selectRowIndexes(IndexSet(integer: 20), byExtendingSelection: false)
        for size in [CGSize(width: 1100, height: 400), CGSize(width: 1200, height: 900), CGSize(width: 1000, height: 700)] {
            window.setContentSize(size)
            window.layoutIfNeeded()
            host.layoutSubtreeIfNeeded()
            #expect(table.selectedRow == 20)
            #expect(scroll.contentView.bounds.height > 0)
            #expect(store.rows.count == 500)
        }
        print("MEMORY_NATIVE_SCROLL_OFFSET=\(scroll.contentView.bounds.minY) SELECTED_ROW=\(table.selectedRow); programmatic native scroll/selection, not WindowServer latency")
    }

    @Test func nativeWorkspaceFitsNarrowAndWideWindows() async {
        let store = MemoryCenterStore(reader: reader())
        await store.load(MemoryCenterQuery())
        let host = NSHostingView(rootView: MemoryCenterView(store: store))
        for width: CGFloat in [480, 720, 960, 1200] {
            host.frame = NSRect(x: 0, y: 0, width: width, height: 700)
            host.layoutSubtreeIfNeeded()
            #expect(host.fittingSize.width <= width + 1)
            #expect(host.bounds.width == width)
        }
    }

    @Test func projectionsBoundLongContentAndEnforceReviewAndMergeEligibility() throws {
        func memory(_ extra: [String: Any]) throws -> MemoryItem {
            var object: [String: Any] = ["id": "memory:a", "kind": "fact", "ownerType": "project", "ownerId": "project:a",
                "sourceType": "extracted", "promotionStatus": "candidate", "content": String(repeating: "长正文\n", count: 10000), "createdAt": "2026-11-02T00:00:00Z"]
            object.merge(extra) { _, new in new }
            return try JSONDecoder().decode(MemoryItem.self, from: JSONSerialization.data(withJSONObject: object))
        }
        let candidate = MemoryCenterRow(try memory([:]))
        #expect(candidate.preview.count <= 240)
        #expect(!candidate.preview.contains("\n"))
        #expect(candidate.canReview)
        #expect(!candidate.canMerge)
        let user = MemoryCenterRow(try memory(["sourceType": "user", "trustLevel": "untrusted"]))
        #expect(!user.canReview)
        let expired = MemoryCenterRow(try memory(["promotionStatus": "active", "trustLevel": "trusted", "expiresAt": "2000-01-01T00:00:00Z"]))
        #expect(expired.inactive)
        #expect(!expired.canMerge)
        let fractionalExpiry = MemoryCenterRow(try memory(["promotionStatus": "active", "trustLevel": "trusted", "expiresAt": "2000-01-01T00:00:00.123Z"]))
        #expect(fractionalExpiry.inactive)
    }
}
