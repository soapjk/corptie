#if os(macOS)
import AppKit
import SwiftUI
import Testing
import WebKit
import CorptieClientCore
@testable import CorptieConversation

@MainActor @Suite struct ResourceLibraryTests {
    @Test func systemPreviewAndExternalEditorsAreLimitedToDocuments() throws {
        for mime in ["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                     "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                     "application/vnd.openxmlformats-officedocument.presentationml.presentation"] {
            #expect(DocumentFileType.usesSystemPreview(mime))
            #expect(!DocumentFileType.canOpen(mime, fileName: "copy.command"))
        }
        #expect(DocumentFileType.canOpen("application/pdf; version=1.7", fileName: "Report.PDF"))
        #expect(!DocumentFileType.canOpen("application/pdf", fileName: "Report.pdf.app"))
        #expect(!DocumentFileType.canOpen("text/plain", fileName: "run.sh"))
        #expect(!DocumentFileType.canOpen("application/vnd.ms-excel.sheet.macroEnabled.12"))
        #expect(!DocumentFileType.canOpen("text/html"))
        #expect(!DocumentFileType.canOpen("application/octet-stream", fileName: "report.pdf"))
        #expect(!DocumentFileType.usesSystemPreview("image/jpeg"))
    }

    private static let names = [
        "macOS Worktree 管理页 · 深色实装截图.png", "macOS Worktree 管理页 · 浅色实装截图.png",
        "投轨 Mac 版 · Agent 访问页设计稿", "我的账号与设备管理修正方案.md", "Worktree 管理页设计方案.pdf",
        "我的账号 · iPhone 深浅外观.png", "移动端回归检查清单.xlsx", "云端设备同步方案.md"
    ]

    private func page(count: Int = 8, more: Bool = false, image: Data? = nil) throws -> Data {
        let rows: [[String: Any]] = (0..<count).map { index in
            let title = Self.names[index % Self.names.count]
            let mime = switch (title as NSString).pathExtension {
            case "png": "image/png"
            case "pdf": "application/pdf"
            case "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            default: "text/markdown"
            }
            let id = "artifact:\(index)"
            var row: [String: Any] = [
                "id": id, "type": "artifact", "title": title,
                "owner": ["type": "project", "id": "work:one"], "projectId": "work:one",
                "summary": title.contains("Worktree") ? "查看工作区、分支和未提交的更改。" : "查看已登录设备、连接状态和远程访问权限。",
                "projectName": "Corptie",
                "sourceTitle": "账号与设备管理", "createdAt": "2026-12-17T02:00:00Z",
                "updatedAt": "2026-12-19T06:05:00Z", "revision": 2, "status": "active",
                "currentVersion": 3, "previewMime": mime,
                "previewState": index == 2 ? "draft" : "approved", "capabilities": ["read"]
            ]
            if let image, mime == "image/png" { row["previewByteLength"] = image.count }
            if index == 0 { row["matchedVersion"] = 1; row["matchedHash"] = "fixed" }
            return row
        }
        var json: [String: Any] = ["schemaVersion": 1, "items": rows, "hasMore": more,
            "counts": ["all": more ? 1000 : count, "draft": 1, "kept": 2, "approved": count - 1],
            "capabilities": ["artifactRetention"]]
        if more { json["nextCursor"] = "next" }
        return try JSONSerialization.data(withJSONObject: json)
    }

    private func client(page: Data, status: Int = 200) throws -> ClientResourceAPI {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:47321")!), data: { request in
            if request.url?.query?.contains("cursor=") == true {
                let end = Data(#"{"schemaVersion":1,"items":[],"hasMore":false,"capabilities":["artifactRetention"]}"#.utf8)
                return (end, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
            return (page, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        return ClientResourceAPI(transport: transport, route: .desktop)
    }

    @Test func recentHistoryIsBoundedAndOnlyRestoresIDsWithinTheAppSuite() throws {
        let suite = "ResourceLibraryTests." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let history = ResourceLibraryState()
        history.restore(from: defaults)
        history.grid = true
        ["one", "two", "three", "four", "two", ""].forEach { history.opened($0) }
        let restored = ResourceLibraryState()
        restored.restore(from: defaults)
        #expect(restored.grid)
        #expect(restored.recentIDs == ["two", "four", "three"])
        restored.forget("two")
        #expect(restored.recentIDs == ["four", "three"])
        #expect(ResourceLibraryState().recentIDs.isEmpty)
    }

    @Test func mergedCatalogSeparatesIdenticalIDsGrantsCursorsAndProjectFilters() async throws {
        let api = try client(page: page(count: 2, more: true))
        let a = ResourceDevice(key: "host/a", name: "同名", api: { api }, openSession: { _ in })
        let b = ResourceDevice(key: "host/b", name: "同名", api: { api }, openSession: { _ in })
        let offline = ResourceDevice(key: "host/c", name: "C", issue: "离线",
                                     api: { Issue.record("offline host must not be queried"); return api }, openSession: { _ in })
        let devices = [a, b, offline]
        let store = ResourceBrowserStore()
        await store.load(devices: devices, query: "", project: "", status: "all", sort: "updated")
        #expect(Set(store.items.map(\.id)).count == 4)
        #expect(store.counts["all"] == 2000)
        #expect(store.error?.contains("离线") == true)
        #expect(store.cursor == "next")
        let first = try #require(store.items.first { $0.id == a.scoped("artifact:0") })
        #expect(try a.original(first).id == "artifact:0")
        #expect(throws: ClientConnectionError.outsideEndpoint) { try b.original(first) }
        let link = ClientResourceFocus(id: "artifact:0", version: 3, hash: "fixed", projectId: "work:one", referenceId: "ref:fixed")
        #expect(a.raw(a.scoped(link)) == link)
        #expect(b.raw(a.scoped(link)) == nil)
        #expect([b].device(for: a.scoped(link).id) == nil)
        await store.load(devices: devices, query: "", project: "", status: "all", sort: "updated", more: true)
        #expect(store.cursor == nil)
        #expect(store.items.count == 4)
        await store.load(devices: devices, query: "", project: b.scoped("work:one"), status: "all", sort: "updated")
        #expect(store.items.count == 2)
        #expect(store.items.allSatisfy { b.raw($0.id) != nil })
    }

    @Test func countsPinsAndPagingFollowTheAuthorizedScope() async throws {
        let api = try client(page: page(count: 50, more: true))
        let store = ResourceBrowserStore()
        await store.load(api: api, query: "", project: "", status: "kept", sort: "updated")
        #expect(store.rows.count == 50)
        #expect(store.days.first?.rows.count == 50)
        #expect(store.counts["all"] == 1000)
        #expect(!store.canCreate && store.canFilterRetention)
        let first = try #require(store.rows.first?.item)
        #expect(first.catalogFocus == ClientResourceFocus(id: first.id, version: 1, hash: "fixed"))
        #expect(first.thumbnailVersion == nil)
        let cache = store.thumbnails
        await store.load(api: api, query: "changed", project: "", status: "all", sort: "updated", more: true)
        #expect(store.cursor == "next")
        await store.load(api: api, query: "", project: "", status: "kept", sort: "updated", more: true)
        #expect(store.cursor == nil)
        #expect(store.counts["all"] == 1000)
        #expect(store.thumbnails === cache)
        let denied = try client(page: Data(), status: 403)
        await store.load(api: denied, query: "", project: "", status: "all", sort: "updated")
        #expect(store.error != nil)
        #expect(store.items.isEmpty && store.rows.isEmpty && store.days.isEmpty && store.counts.isEmpty)
        #expect(store.thumbnails !== cache)
        #expect(!store.canFilterRetention)
    }

    @Test func readingRowFollowsTheFixedVersionAndTheVersionPickerWithoutChangingTheCatalog() throws {
        let items = try JSONDecoder().decode(ClientResourcePage.self, from: page(count: 2)).items
        try #require(items.count == 2)
        let library = ResourceLibraryState()
        let focus = ClientResourceFocus(id: items[1].id, version: 1, referenceId: "pin")
        #expect(library.versionOverride(for: items[1], focus: focus) == 1)
        library.readingVersion = 2
        #expect(library.versionOverride(for: items[1], focus: focus) == 2)
        #expect(library.versionOverride(for: items[0], focus: focus) == nil)
        library.readingVersion = 3
        #expect(library.versionOverride(for: items[1], focus: focus) == nil)
        library.readingVersion = nil
        #expect(library.versionOverride(for: items[0], focus: items[0].catalogFocus) == nil)
        #expect(items[0].matchedVersion == 1 && items[1].currentVersion == 3)
    }

    @Test func narrowLayoutsKeepSpaceForNamesAndNeverRequireThreePanes() {
        for width: CGFloat in [360, 420, 480, 550, 660, 670, 783, 1064, 1440] {
            let layout = ResourceLibraryLayout(width: width)
            let columns = (layout.showsTime ? layout.timeWidth + 8 : 0) + (layout.showsProject ? layout.projectWidth + 8 : 0)
            let label = width - 2 * layout.inset - columns - layout.versionWidth - 40 - 48
            #expect(label > 140)
            #expect((width - 2 * layout.inset - CGFloat(layout.columns - 1) * 14) / CGFloat(layout.columns) >= 150)
            #expect(ResourceLibraryLayout.inlineInspector(width: width) == (width >= 880))
        }
        #expect(ResourceCategory.available(retention: false) == [.all, .draft, .approved])
        #expect(ResourceCategory.available(retention: true).count == 5)
    }

    @Test func thumbnailsAreBoundedCoalescedAndDeclineDifferentPins() async throws {
        let bitmap = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1100, pixelsHigh: 440,
            bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0))
        let bytes = try #require(bitmap.representation(using: .png, properties: [:]))
        let result = await ResourceImagePreview.load(.bytes(bytes), limit: 560)
        let image = try #require(result)
        #expect(image.width <= 560 && image.height <= 224)
        let cache = ResourceThumbnailCache()
        var calls = 0
        let work: @MainActor () async -> CGImage? = { calls += 1; await Task.yield(); return image }
        let first = Task { await cache.image(key: "one:1", load: work) }
        let second = Task { await cache.image(key: "one:1", load: work) }
        _ = await (first.value, second.value)
        #expect(calls == 1)
        _ = await cache.image(key: "one:2", load: work)
        #expect(calls == 2)
        let input = try page(count: 2, image: bytes)
        let row = try #require(JSONDecoder().decode(ClientResourcePage.self, from: input).items.first)
        #expect(row.thumbnailVersion == 1)
        let payload = try #require(JSONSerialization.jsonObject(with: input) as? [String: Any])
        let rows = try #require(payload["items"] as? [[String: Any]])
        let record = String(decoding: try JSONSerialization.data(withJSONObject: rows[0]), as: UTF8.self)
        let invalid = try client(page: Data("""
        {"schemaVersion":1,"resource":\(record),
         "versions":[{"version":1,"contentHash":"other","byteLength":\(bytes.count),"mimeType":"image/png","approvalStatus":"approved","createdAt":"now"}],
         "references":[{"id":"r","version":1,"policy":"fixed"}],"targets":[],"versionsTruncated":false,"referencesTruncated":false}
        """.utf8))
        var localOpens = 0
        let source = ResourcePreviewSource(active: true, cache: cache, api: { invalid }, file: { _ in
            localOpens += 1
            throw ClientConnectionError.invalidResponse
        })
        let rejected = await source.thumbnail(row, version: 1)
        #expect(rejected == nil)
        #expect(localOpens == 0)
    }

    private func savePreview(_ bitmap: NSBitmapImageRep, name: String) throws {
        guard ProcessInfo.processInfo.environment["CORPTIE_CAPTURE_RESOURCE_LIBRARY"] == "1" else { return }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("library-\(name)-\(UUID().uuidString).png")
        let png = try #require(bitmap.representation(using: .png, properties: [:]))
        try png.write(to: file)
        print("RESOURCE_PREVIEW \(file.path)")
    }

    @Test func libraryRendersLightListAndDarkGridWithBoundedVisibleWork() async throws {
        _ = NSApplication.shared
        let store = ResourceBrowserStore()
        let library = ResourceLibraryState()
        let client = try client(page: page(count: 100, more: true))
        await store.load(api: client, query: "", project: "", status: "all", sort: "updated")
        try #require(store.rows.count == 100)
        #expect(store.rows[0].item.coverTitle == "macOS Worktree 管理页 · 深色实装截图")
        #expect(store.rows[2].item.coverTitle == store.rows[2].item.title)
        #expect(store.rows[6].item.catalogTypeName == "XLSX")
        library.opened("artifact:3")
        library.opened("artifact:4")
        library.opened("artifact:5")
        var unexpectedRequests = 0
        let source = ResourcePreviewSource(active: true, cache: store.thumbnails, api: {
            unexpectedRequests += 1
            return client
        }, file: nil)
        let grid = ResourceLibrary(store: store, library: library, title: "全部资源", project: "", status: "all",
            searching: false, sort: .constant("updated"), source: source, layout: nil, reveal: nil, select: { _, _ in },
            messages: { EmptyView() }, footer: { EmptyView() })
        let host = NSHostingView(rootView: grid.environment(\.locale, Locale(identifier: "zh-Hans")))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: -5000, y: -5000, width: 783, height: 812),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        window.orderBack(nil)
        for (width, dark, tiles) in [(783, false, false), (508, false, false), (360, true, true), (1064, true, true)] {
            library.grid = tiles
            window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            window.setContentSize(NSSize(width: width, height: 812))
            host.frame = window.contentView!.bounds
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(90))
            host.layoutSubtreeIfNeeded()
            let start = ContinuousClock.now
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            print("RESOURCE_LIBRARY width=\(width) grid=\(tiles) capture=\(start.duration(to: .now))")
            #expect(abs(host.bounds.width - CGFloat(width)) < 1)
            let background = try #require(bitmap.colorAt(x: 4, y: 4)?.usingColorSpace(.deviceRGB))
            #expect(background.alphaComponent > 0.95)
            #expect(dark ? background.redComponent < 0.5 : background.redComponent > 0.5)
            try savePreview(bitmap, name: String(width))
        }
        #expect(unexpectedRequests == 0)
    }

    @Test func rowActionsResolveTheDisplayedPinAndRejectStaleRevisions() async throws {
        let input = try page(count: 2)
        let row = try #require(JSONDecoder().decode(ClientResourcePage.self, from: input).items.first)
        let pageObject = try #require(JSONSerialization.jsonObject(with: input) as? [String: Any])
        let rows = try #require(pageObject["items"] as? [[String: Any]])
        func api(revision: Int, referenced: Bool) throws -> ClientResourceAPI {
            var record = rows[0]
            record["revision"] = revision
            let version: [String: Any] = ["version": 1, "contentHash": "fixed", "byteLength": 15, "mimeType": "image/png",
                                          "approvalStatus": "approved", "createdAt": "now"]
            let ref: [String: Any] = ["id": "pin", "version": 1, "policy": "fixed"]
            let payload: [String: Any] = ["resource": record, "schemaVersion": 1, "versions": [version],
                "references": referenced ? [ref] : [], "targets": [], "referencesTruncated": false, "versionsTruncated": false]
            return try client(page: JSONSerialization.data(withJSONObject: payload))
        }
        var revealed: [ClientResourceFocus] = []
        let action = ResourceLibraryCommand(item: row, kind: .reveal)
        for linked in [true, false] {
            _ = try await action.perform(api: api(revision: 2, referenced: linked), reveal: { revealed.append($0) })
        }
        do {
            _ = try await action.perform(api: api(revision: 3, referenced: true), reveal: { revealed.append($0) })
            Issue.record("A stale selection reached Finder")
        } catch is ResourceLibraryCommand.Failure { }
        let selected = ClientResourceFocus(id: row.id, version: 1, hash: "fixed", projectId: "work:one")
        #expect(revealed == [selected, selected])
    }

    @Test(arguments: ["application/pdf", "image/png", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"])
    func remoteBinaryPreviewWaitsForOneExplicitAction(mime: String) async throws {
        _ = NSApplication.shared
        let catalog = try page()
        let payload = try #require(JSONSerialization.jsonObject(with: catalog) as? [String: Any])
        let rows = try #require(payload["items"] as? [[String: Any]])
        var row = rows[3]
        row["capabilities"] = ["read", "export"]
        let record = String(decoding: try JSONSerialization.data(withJSONObject: row), as: UTF8.self)
        let metadata = Data("""
        {"schemaVersion":1,"resource":\(record),"versions":[
          {"version":3,"byteLength":3145728,"mimeType":"\(mime)","approvalStatus":"draft","createdAt":"now"}],
          "references":[],"targets":[],"versionsTruncated":false,"referencesTruncated":false}
        """.utf8)
        let log = LibraryReadLog()
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:47321")!), data: { request in
            let url = try #require(request.url)
            let data: Data
            switch url.lastPathComponent {
            case "projects": data = Data(#"{"schemaVersion":1,"items":[],"hasMore":false}"#.utf8)
            case "resources": data = catalog
            case "read", "commands":
                await log.record([URLQueryItem(name: url.lastPathComponent, value: nil)])
                throw URLError(.networkConnectionLost)
            default: data = metadata
            }
            return (data, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let browser = ResourceBrowser(focus: .constant(.init(id: "artifact:3", version: 3)), active: true,
            projects: [("work:one", "Corptie")], api: { ClientResourceAPI(transport: transport, route: .pairedDevice) },
            openSession: { _ in }, columnLayout: .init(sidebarBackground: .white, readingBackground: .white),
            desktopColumns: { _, reader, _, _, _ in reader })
        let host = NSHostingView(rootView: browser.environment(\.locale, Locale(identifier: "zh-Hans"))
            .environment(\.accessibilityEnabled, true))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: -5000, y: -5000, width: 960, height: 650),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        window.orderBack(nil)
        let action = mime == "image/png" ? "加载原图" : "系统预览"
        for _ in 0..<60 {
            if conversationTestControls(host).contains(where: { $0.text == action }) { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(await log.reads.isEmpty)
        let controls = conversationTestControls(host).filter { $0.role == .button }
        let button: AnyObject = try #require(controls.first { $0.text == action }?.element, "Actions: \(controls.map(\.text))")
        try #require(button.accessibilityPerformPress?() == true)
        for _ in 0..<40 {
            if await !log.reads.isEmpty { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(await log.reads.map { $0.first?.name } == ["commands"])
    }

    @Test(arguments: [false, true])
    func desktopReaderPreservesDraftOrSessionPinWithoutExposingPrivateStorageOnResize(pinned: Bool) async throws {
        _ = NSApplication.shared
        let start = "<!doctype html><meta charset=utf-8><style>button{width:123px}</style><!--"
        let first = start + String(repeating: " ", count: 65536 - start.utf8.count - 3) + "-->"
        let interaction = """
        <button onclick="this.textContent='已切换'">场景一</button>
        <script>document.title = '已就绪'</script>
        """
        let last = interaction + String(repeating: " ", count: 81887 - 65536 - interaction.utf8.count)
        let catalog = try page()
        let payload = try #require(JSONSerialization.jsonObject(with: catalog) as? [String: Any])
        let rows = try #require(payload["items"] as? [[String: Any]])
        var row = rows[3]
        row["currentVersion"] = 2
        row["title"] = "Review.html"
        let record = String(decoding: try JSONSerialization.data(withJSONObject: row), as: UTF8.self)
        let metadata = Data("""
        {"schemaVersion":1,"resource":\(record),"versions":[
         {"version":2,"byteLength":81887,"mimeType":"text/html","approvalStatus":"draft","createdAt":"2026-12-19T08:00:00Z"},
         {"version":1,"contentHash":"fixed","byteLength":32,"mimeType":"text/markdown","approvalStatus":"approved","createdAt":"2026-12-16T08:00:00Z"}],
         "references":[{"id":"r","logicalSessionId":"logical:main","version":1,"hash":"fixed","policy":"fixed"}],
         "targets":[],"versionsTruncated":false,"referencesTruncated":false}
        """.utf8)
        let log = LibraryReadLog()
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:47321")!), data: { request in
            let url = request.url!
            let params = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let data: Data
            switch url.lastPathComponent {
            case "projects": data = Data(#"{"schemaVersion":1,"items":[],"hasMore":false}"#.utf8)
            case "resources": data = catalog
            case "read":
                await log.record(params)
                if pinned {
                    data = Data(###"{"artifactId":"artifact:3","version":1,"referenceId":"r","contentHash":"fixed","mimeType":"text/markdown","content":"## 设备列表\n\n查看已登录的设备和当前连接状态。","encoding":"utf-8","range":{"offset":0,"nextOffset":null},"complete":true}"###.utf8)
                } else {
                    let more = params.contains(URLQueryItem(name: "offset", value: "65536"))
                    let range: [String: Int] = more ? ["offset": 65536] : ["offset": 0, "nextOffset": 65536]
                    data = try JSONSerialization.data(withJSONObject: [
                        "artifactId": "artifact:3", "version": 2, "referenceId": "work-scope", "mimeType": "text/html",
                        "content": more ? last : first, "encoding": "utf-8", "range": range, "complete": more
                    ])
                }
            default:
                #expect(params.contains(URLQueryItem(name: "referenceId", value: "r")) == pinned)
                #expect(params.contains(URLQueryItem(name: "version", value: pinned ? "1" : "2")))
                data = metadata
            }
            return (data, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let focus = ClientResourceFocus(id: "artifact:3", version: pinned ? 1 : 2, hash: pinned ? "fixed" : nil,
                                        projectId: "work:one", referenceId: pinned ? "r" : nil)
        var opened: [ClientResourceFocus] = []
        let browser = ResourceBrowser(focus: .constant(focus), active: true, projects: [("work:one", "Corptie")],
            api: { ClientResourceAPI(transport: transport, route: .desktop) }, openSession: { _ in },
            openFile: { opened.append($0) },
            columnLayout: .init(sidebarBackground: Color(nsColor: .windowBackgroundColor),
                                readingBackground: Color(nsColor: .textBackgroundColor)),
            desktopColumns: { sidebar, reader, _, _, _ in
                AnyView(HStack(spacing: 0) {
                    sidebar.frame(width: 312).background(Color(nsColor: .windowBackgroundColor))
                    reader.background(Color(nsColor: .textBackgroundColor))
                })
            })
        let host = NSHostingView(rootView: browser.environment(\.locale, Locale(identifier: "zh-Hans"))
            .environment(\.accessibilityEnabled, true))
        host.sizingOptions = []
        let window = NSWindow(contentRect: NSRect(x: -5000, y: -5000, width: 1376, height: 790),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        window.appearance = NSAppearance(named: pinned ? .darkAqua : .aqua)
        window.orderBack(nil)
        func findWeb(_ view: NSView) -> WKWebView? {
            if let web = view as? WKWebView { return web }
            for child in view.subviews {
                if let web = findWeb(child) { return web }
            }
            return nil
        }
        func readyWeb() async throws -> WKWebView {
            for _ in 0..<160 {
                if let web = findWeb(host), web.title == "已就绪", !web.isLoading { return web }
                try await Task.sleep(for: .milliseconds(50))
            }
            throw URLError(.timedOut)
        }
        func press(_ label: String) throws {
            let buttons = conversationTestControls(host).filter { $0.role == .button }
            let button: AnyObject = try #require(buttons.first { $0.text == label }?.element,
                                                  "Reader buttons: \(buttons.map(\.text))")
            try #require(button.accessibilityPerformPress?() == true)
        }
        var display: WKWebView?
        if !pinned {
            let web = try await readyWeb()
            display = web
            #expect(!web.configuration.websiteDataStore.isPersistent)
            let isolated = try await web.callAsyncJavaScript("""
                if (self.origin !== 'null' || window.webkit?.messageHandlers?.corptieDetail ||
                    window.webkit?.messageHandlers?.recordCard) return false
                try { await fetch('data:text/plain,blocked'); return false } catch { return true }
                """, arguments: [:], contentWorld: .page)
            #expect(isolated as? Bool == true)
            let clicked = try await web.evaluateJavaScript("""
                const button = document.querySelector('button')
                button.click()
                getComputedStyle(button).width + ':' + button.textContent
                """)
            #expect(clicked as? String == "123px:已切换")
        }
        for width: CGFloat in [1376, 1095, 720, 1376] {
            window.setContentSize(NSSize(width: width, height: 790))
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(140))
            #expect(abs(host.frame.width - width) < 1)
            if let display {
                #expect(display === findWeb(host))
                #expect(abs(display.bounds.width - (width - 312)) < 2)
                let label = try await display.evaluateJavaScript("document.querySelector('button').textContent")
                #expect(label as? String == "已切换")
            }
        }
        if !pinned {
            try press("源码")
            try await Task.sleep(for: .milliseconds(160))
            #expect(findWeb(host) == nil)
            try press("预览")
            _ = try await readyWeb()
        } else { #expect(findWeb(host) == nil) }
        let controls = conversationTestControls(host)
        #expect(!controls.contains { $0.role == .button && ["打开", "保存并打开…"].contains($0.text) })
        #expect(opened.isEmpty)
        let detail = try JSONDecoder().decode(ClientResourceDetail.self, from: metadata)
        let selected = try detail.selection(for: focus)
        #expect(detail.fileFocus(for: selected, original: focus) == focus)
        let requests = await log.reads
        #expect(requests.count == (pinned ? 1 : 2))
        if !pinned {
            #expect(requests.last?.contains(URLQueryItem(name: "referenceId", value: "work-scope")) == true)
            #expect(Set(requests.compactMap { $0.first { $0.name == "readId" }?.value }).count == 1)
        }
        let query = try #require(requests.first)
        #expect(query.contains(URLQueryItem(name: "version", value: pinned ? "1" : "2")))
        #expect(query.first { $0.name == "referenceId" }?.value == focus.referenceId)
        #expect(query.first { $0.name == "hash" }?.value == focus.hash)
        if ProcessInfo.processInfo.environment["CORPTIE_CAPTURE_RESOURCE_LIBRARY"] == "1" {
            host.layoutSubtreeIfNeeded()
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            try savePreview(bitmap, name: "reader")
        }
    }
}

private actor LibraryReadLog {
    private(set) var reads: [[URLQueryItem]] = []
    func record(_ params: [URLQueryItem]) { reads.append(params) }
}
#endif
