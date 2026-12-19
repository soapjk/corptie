import Foundation
import Testing
#if os(macOS)
import AppKit
import SwiftUI
#endif
import CorptieClientCore
@testable import CorptieConversation

@MainActor @Suite struct ResourceBrowserTests {
    @Test func phoneGroupsUseChosenDateAndKeepVersionPinsAndUndatedResults() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Asia/Shanghai"))
        func row(_ id: String, updated: String) throws -> ClientResourceSummary {
            let fields: [String: Any] = [
                "id": id, "type": "artifact", "title": id, "summary": "", "owner": ["type": "project"],
                "projectName": "Work", "sourceTitle": "", "updatedAt": updated, "createdAt": "2026-12-17T09:00:00Z",
                "revision": 4, "status": "active", "currentVersion": 4, "matchedVersion": 2,
                "matchedHash": "pinned", "capabilities": ["read"]
            ]
            return try JSONDecoder().decode(ClientResourceSummary.self, from: JSONSerialization.data(withJSONObject: fields))
        }
        let rows = try [row("a", updated: "2026-12-19T09:00:00Z"), row("b", updated: "2026-12-18T16:30:00Z"),
                        row("c", updated: "2026-12-18T10:00:00Z"), row("d", updated: "bad")]
        let groups = ResourceCatalogDay.grouped(rows, sort: "updated", calendar: calendar)
        #expect(groups.map { $0.rows.map(\.id) } == [["a", "b"], ["c"], ["d"]])
        #expect(groups.first?.rows.first?.item.matchedVersion == 2)
        #expect(groups.first?.rows.first?.item.matchedHash == "pinned")
        #expect(groups.last?.id == nil)
        #expect(ResourceCatalogDay.grouped(rows, sort: "created", calendar: calendar).count == 1)
    }
    @Test func labelledToolbarActionsWrapAndRemainWithinNarrowReaders() {
        let sizes = [CGSize(width: 180, height: 28), .init(width: 156, height: 28),
            .init(width: 100, height: 28), .init(width: 108, height: 28),
            .init(width: 172, height: 28), .init(width: 70, height: 28)]
        for width: CGFloat in [240, 320, 400, 700, 1100] {
            let layout = ResourceToolbarLayout.arrangement(sizes: sizes, width: width)
            #expect(layout.frames.count == sizes.count)
            #expect(layout.frames.allSatisfy { $0.minX >= 0 && $0.maxX <= width && $0.height == 28 })
            #expect(layout.frames.last!.maxY == layout.size.height)
            for pair in zip(layout.frames, layout.frames.dropFirst()) {
                #expect(!pair.0.intersects(pair.1))
            }
            if width == 1100 { #expect(layout.size.height == 28) }
            if width == 240 { #expect(layout.size.height > 28) }
        }
    }

    @Test func columnWidthPreservesReaderSpaceWhenWindowShrinks() {
        for width in [700.0, 701, 780, 900, 1200, 1920] {
            for preferred in [100.0, 240, 300, 480, 700] {
                let result = ResourceBrowserColumnLayout.sidebarWidth(preferred: preferred, available: width)
                #expect(result >= 240 && result <= 480)
                #expect(width - result - 1 >= 400)
            }
        }
        #expect(ResourceBrowserColumnLayout.sidebarWidth(preferred: 480, available: 700) == 299)
        #expect(ResourceBrowserColumnLayout.sidebarWidth(preferred: 480, available: 1200) == 480)
    }
    private func api() throws -> ClientResourceAPI {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:47321")!), data: { request in
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems?.first { $0.name == "query" }?.value ?? ""
            if query == "failure" { throw URLError(.notConnectedToInternet) }
            if query == "old" { try? await Task.sleep(for: .milliseconds(100)) }
            let row: [String: Any] = ["id": "artifact:\(query)", "type": "artifact", "title": query, "summary": "", "owner": ["type": "project", "id": "project:one"], "projectId": "project:one", "projectName": "One", "sourceTitle": "", "updatedAt": "now", "createdAt": "now", "revision": 1, "status": "active", "currentVersion": 1, "capabilities": ["read"]]
            let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "items": [row], "hasMore": false])
            return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        return ClientResourceAPI(transport: transport, route: .desktop)
    }
    @Test func failurePreservesLastGoodResultsAndReportsFailure() async throws {
        let store = ResourceBrowserStore(), api = try api()
        await store.load(api: api, query: "good", project: "", status: "all", sort: "updated")
        await store.load(api: api, query: "failure", project: "", status: "all", sort: "updated")
        #expect(store.items.first?.title == "good"); #expect(store.error != nil); #expect(!store.loading)
    }
    @Test func lateResponsesCannotReplaceNewSearchOrSurviveScopeReset() async throws {
        let store = ResourceBrowserStore(), api = try api()
        let old = Task { await store.load(api: api, query: "old", project: "", status: "all", sort: "updated") }
        try await Task.sleep(for: .milliseconds(15))
        await store.load(api: api, query: "new", project: "", status: "all", sort: "updated")
        await old.value
        #expect(store.items.first?.title == "new")
        let pending = Task { await store.load(api: api, query: "old", project: "", status: "all", sort: "updated") }
        try await Task.sleep(for: .milliseconds(15)); store.reset(); await pending.value
        #expect(store.items.isEmpty); #expect(store.error == nil); #expect(!store.loading)
    }
    #if os(macOS)
    @Test func screenshotPreviewDecodesJPEGFromFileAndPagedBytes() async throws {
        #expect(ResourceImagePreview.matches(mimeType: "image/jpeg", title: "全页截图"))
        #expect(ResourceImagePreview.matches(mimeType: "application/octet-stream", title: "全页截图.JPG"))
        let bitmap = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 24, pixelsHigh: 96,
            bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0))
        let bytes = try #require(bitmap.representation(using: .jpeg, properties: [:]))
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try bytes.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        for source in [ResourceImagePreview.Source.file(url), .bytes(bytes)] {
            let image = await ResourceImagePreview.load(source)
            #expect(image?.width == 24)
            #expect(image?.height == 96)
        }
    }

    @Test func columnBackgroundsFillTheViewportAtDifferentSizes() throws {
        for size in [NSSize(width: 1200, height: 700), .init(width: 700, height: 900),
                     .init(width: 1000, height: 620)] {
            let browser = ResourceBrowser(focus: .constant(nil), active: false,
                connected: false, projects: [], api: { throw ClientConnectionError.invalidResponse },
                openSession: { _ in }, columnLayout: .init(
                    sidebarBackground: Color(red: 1, green: 0, blue: 0),
                    readingBackground: Color(red: 0, green: 0, blue: 1), contentTopInset: 32))
            // Offscreen rasterization checks column paint, not screen latency.
            let renderer = ImageRenderer(content: browser.frame(width: size.width, height: size.height))
            renderer.scale = 1
            let image = try #require(renderer.cgImage)
            let bitmap = NSBitmapImageRep(cgImage: image)
            for y in [2, bitmap.pixelsHigh - 3] {
                let sidebar = try #require(bitmap.colorAt(x: 2, y: y)?.usingColorSpace(.deviceRGB))
                let reader = try #require(bitmap.colorAt(x: bitmap.pixelsWide - 3, y: y)?.usingColorSpace(.deviceRGB))
                print("RESOURCE_COLUMN_PAINT size=\(size) y=\(y) sidebar=\(sidebar) reader=\(reader)")
                #expect(sidebar.redComponent > 0.9 && sidebar.blueComponent < 0.1)
                #expect(reader.blueComponent > 0.9 && reader.redComponent < 0.1)
            }
        }
    }

    @Test func markdownDocumentTablesFollowTheReaderWidthWhenItsWindowResizes() throws {
        _ = NSApplication.shared
        let source = "# 文档\n\n| 时间 | 安排 | 备注 |\n| --- | --- | --- |\n| 07:30 | 早餐 | 休息 |\n"
        let chunk = ResourceDocumentChunk(id: 0, text: source)
        let host = NSHostingView(rootView: ScrollView {
            LazyVStack(alignment: .leading) { ResourceDocumentView(chunk: chunk) }.padding(20)
        })
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 360, height: 500),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.close() }
        func tables(_ view: NSView) -> [ClickActivatedTableScrollView] {
            (view as? ClickActivatedTableScrollView).map { [$0] } ?? view.subviews.flatMap(tables)
        }
        var originalTable: ClickActivatedTableScrollView?
        for width: CGFloat in [360, 720, 1120, 480] {
            window.setContentSize(.init(width: width, height: 500))
            host.frame = .init(x: 0, y: 0, width: width, height: 500)
            for _ in 0..<6 {
                host.layoutSubtreeIfNeeded()
                RunLoop.main.run(until: Date().addingTimeInterval(0.01))
            }
            let table = try #require(tables(host).first)
            print("ARTIFACT_TABLE_WIDTH viewport=\(width) table=\(table.bounds.width) content=\(table.documentView?.frame.width ?? 0)")
            #expect(abs(table.bounds.width - (width - 40)) < 1)
            #expect(abs((table.documentView?.frame.width ?? 0) - table.contentSize.width) < 1)
            if let originalTable { #expect(table === originalTable) }
            else { originalTable = table }
        }
        #expect(chunk.text == source)
    }
    #endif

    @Test func documentPreparesSharedMathOnceAndPreservesSourceForCopy() {
        let source = #"\[夏普比率=\frac{收益}{风险}\]"#
        let chunk = ResourceDocumentChunk(id: 0, text: source)
        #expect(chunk.text == source)
        #expect(chunk.blocks.contains { $0.attributed.flatMap { MessageMarkdown.mathCopyText(from: $0) } == source })
    }
}
