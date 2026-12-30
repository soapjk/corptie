import Foundation
import CryptoKit
import Testing
@testable import CorptieClientCore

@Suite struct ClientResourceTests {
    @Test func remoteFileRequestPinsTheMessageAndReleasesTheCopy() async throws {
        let endpoint = try BackendEndpoint(#require(URL(string: "http://127.0.0.1")))
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/sessions/session:one/resources")
            let items = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
            #expect(items.contains(.init(name: "itemId", value: "original:42")))
            #expect(items.contains(.init(name: "path", value: "/work/A B.md")))
            return (Data("content".utf8), try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                headerFields: ["Content-Type": "text/plain; charset=utf-8"])))
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let url: URL
        do {
            let file = try await ClientSessionAPI(transport: transport).messageFile(
                sessionId: "session:one", itemId: "original:42", path: "/work/A B.md")
            url = file.url
            #expect(file.fileName == "A B.md")
            #expect(try Data(contentsOf: url) == Data("content".utf8))
            withExtendedLifetime(file) {}
        }
        #expect(!FileManager.default.fileExists(atPath: url.path))
        await #expect(throws: ClientConnectionError.invalidResponse) {
            try await ClientResourceExport.temporaryFile(Data(), named: "../unsafe", mimeType: "text/plain")
        }
    }

    @Test func workspaceRequestsUseTheOriginalSessionAndRejectChangedBindings() async throws {
        let endpoint = try BackendEndpoint(#require(URL(string: "http://127.0.0.1")))
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/sessions/worker/workspace-files")
            #expect(request.httpMethod == "POST")
            let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
            let response: String
            if body["action"] == "list" {
                #expect(body == ["action": "list", "path": ""])
                response = #"{"schemaVersion":1,"binding":"one","entries":[{"name":"Report.pdf","directory":false}]}"#
            } else {
                #expect(body == ["action":"read","path":"Report.pdf","binding":"one"])
                response = #"{"schemaVersion":1,"binding":"two","mimeType":"application/pdf","dataBase64":"eA=="}"#
            }
            return (Data(response.utf8), try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let api = ClientSessionAPI(transport: transport)
        let directory = try await api.workspaceDirectory(sessionId: "worker", path: "", binding: nil)
        #expect(directory.entries.first?.name == "Report.pdf")
        await #expect(throws: ClientConnectionError.invalidResponse) {
            try await api.workspaceFile(sessionId: "worker", path: "Report.pdf", binding: directory.binding)
        }
    }

    @Test func workspaceLinksPreserveThePinAndAreReadFromTheIssuingDevice() async throws {
        let hash = String(repeating: "a", count: 64)
        let url = try #require(URL(string: "artifact:shared%3Adoc?version=2&hash=\(hash)&referenceId=pin%3Aone"))
        let pin = try #require(ClientResourceFocus(artifactLink: url))
        #expect(pin == ClientResourceFocus(id: "artifact:shared:doc", version: 2, hash: hash, referenceId: "pin:one"))
        let host = UUID(), principal = UUID()
        let grant = ClientSharedHost(hostId: host, name: "Linux", scope: "workspace", principalId: principal)
        let base = BackendTransport(endpoint: try BackendEndpoint(#require(URL(string: "http://127.0.0.1"))), data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/hosts/\(host.uuidString.lowercased())/api/client/v1/resources/artifact:shared:doc/read")
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == principal.uuidString.lowercased())
            let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
            #expect(query.contains(.init(name: "hash", value: hash)))
            #expect(query.contains(.init(name: "referenceId", value: "pin:one")))
            #expect(query.contains(.init(name: "version", value: "2")))
            let data = Data("""
            {"artifactId":"artifact:shared:doc","version":2,"contentHash":"\(hash)","referenceId":"pin:one",
             "mimeType":"text/markdown","content":"# Linux","range":{"offset":0},"complete":true}
            """.utf8)
            return (data, try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        let api = ClientResourceAPI(transport: try base.workspaceTransport(to: grant), route: .pairedDevice)
        let result = try await api.read(pin.id, version: 2, hash: pin.hash, referenceId: pin.referenceId, offset: 0, readId: "pinned-remote")
        #expect(result.content == "# Linux")
    }

    static let item = """
    {"id":"artifact:one","type":"artifact","title":"SDK","summary":"plan","owner":{"type":"session","id":"session:one"},"projectId":null,"projectName":"","sourceSessionId":"session:one","sourceTitle":"Source","updatedAt":"2026-10-18T00:00:00Z","createdAt":"2026-10-18T00:00:00Z","revision":1,"status":"active","currentVersion":1,"approvedVersion":null,"previewHash":null,"previewState":"draft","capabilities":["read"]}
    """
    @Test func legalSessionOwnershipAndPartialMalformedRowsDoNotEraseThePage() throws {
        let data = Data("{\"schemaVersion\":1,\"items\":[\(Self.item),{\"id\":\"bad\"}],\"hasMore\":false,\"nextCursor\":null}".utf8)
        let page = try JSONDecoder().decode(ClientResourcePage.self, from: data)
        #expect(page.items.count == 1); #expect(page.invalidItemCount == 1)
        #expect(page.items[0].projectId == nil); #expect(page.items[0].owner.id == "session:one")
        #expect(page.items[0].approvedVersion == nil)
        #expect(page.counts == nil)
        #expect(page.items[0].previewMime == nil)
    }
    @Test func onlyExplicitlyRetainedSessionResourcesCanLackAnOwnerID() throws {
        let unbound = Self.item.replacingOccurrences(of: #""id":"session:one""#, with: #""id":null"#)
        let kept = unbound.dropLast() + #","retainedAfterDeletion":true}"#
        let project = kept.replacingOccurrences(of: #""type":"session""#, with: #""type":"project""#)
        let empty = kept.replacingOccurrences(of: #""id":null"#, with: #""id":"""#)
        let data = Data("""
        {"schemaVersion":1,"items":[\(unbound),\(kept),\(project),\(empty)],"hasMore":false}
        """.utf8)
        let page = try JSONDecoder().decode(ClientResourcePage.self, from: data)
        #expect(page.invalidItemCount == 3)
        #expect(page.items.count == 1)
        #expect(page.items.first?.retainedAfterDeletion == true)
        #expect(page.items.first?.owner.id == nil)
    }

    @Test func libraryCountsAndPreviewDescriptorAreAdditive() throws {
        let row = Self.item.dropLast() + #","previewMime":"image/png","previewByteLength":132,"matchedVersion":1}"#
        let data = Data("""
        {"schemaVersion":1,"items":[\(row)],"hasMore":true,"nextCursor":"opaque",
         "counts":{"all":409,"kept":5,"draft":-1}}
        """.utf8)
        let page = try JSONDecoder().decode(ClientResourcePage.self, from: data)
        #expect(page.counts == ["all": 409, "kept": 5])
        #expect(page.items.first?.previewMime == "image/png")
        #expect(page.items.first?.previewByteLength == 132)
        #expect(page.items.first?.matchedVersion == 1)
    }
    @Test func invalidSchemaAndCursorContractsFailInsteadOfBecomingEmpty() {
        for json in ["{\"schemaVersion\":2,\"items\":[],\"hasMore\":false}", "{\"schemaVersion\":1,\"items\":[],\"hasMore\":true,\"nextCursor\":null}"] {
            #expect(throws: (any Error).self) { try JSONDecoder().decode(ClientResourcePage.self, from: Data(json.utf8)) }
        }
    }
    @Test func desktopAndPairedRoutesReadByVersionWithoutHash() async throws {
        for route in [ClientResourceAPI.Route.desktop, .pairedDevice] {
            let prefix = route == .desktop ? "/resources/" : "/client/v1/resources/"
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:47321")!), data: { request in
                #expect(request.url!.path.hasPrefix(prefix))
                let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)!.queryItems!
                #expect(query.first { $0.name == "version" }?.value == "3")
                #expect(!query.contains { $0.name == "hash" || $0.name == "contentHash" })
                #expect(query.first { $0.name == "offset" }?.value == "0")
                let json = "{\"artifactId\":\"artifact:one\",\"version\":3,\"contentHash\":\"\(String(repeating: "a", count: 64))\",\"mimeType\":\"text/markdown\",\"content\":\"中文公式\",\"encoding\":\"utf-8\",\"range\":{\"offset\":0,\"nextOffset\":null},\"complete\":true}"
                return (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            let page = try await ClientResourceAPI(transport: transport, route: route).read("artifact:one", version: 3, offset: 0, readId: "test-read-123")
            #expect(page.content == "中文公式")
        }
    }

    @Test func htmlRequiresCompleteUTF8ForOneAuthorizedVersion() async throws {
        let first = "<!doctype html><title>页面</title>"
        let last = "<button>切换</button>"
        let bytes = Data((first + last).utf8)
        let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let mime = "Text/HTML; charset=utf-8"
        let version = ClientResourceDetail.Version(version: 3, contentHash: hash, byteLength: bytes.count,
                                                   mimeType: mime, approvalStatus: "draft", createdAt: "now")
        for scenario in ["valid", "remote", "truncated", "wrongOffset", "wrongHash", "wrongReference", "wrongMime", "wrongEncoding"] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
                let url = try #require(request.url)
                let params = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
                let next = params.contains(URLQueryItem(name: "offset", value: String(first.utf8.count)))
                #expect(params.contains(URLQueryItem(name: "referenceId", value: "pin")))
                #expect(params.contains(URLQueryItem(name: "readId", value: "html-preview")))
                #expect(params.contains(URLQueryItem(name: "hash", value: hash)))
                let complete = next || scenario == "truncated"
                var range = ["offset": next ? first.utf8.count : 0]
                if !complete { range["nextOffset"] = scenario == "wrongOffset" ? first.count : first.utf8.count }
                let page: [String: Any] = [
                    "artifactId": "artifact:one", "version": 3, "contentHash": hash,
                    "referenceId": next && scenario == "wrongReference" ? "changed" : "pin",
                    "mimeType": next && scenario == "wrongMime" ? "text/plain" : mime,
                    "encoding": scenario == "wrongEncoding" ? "base64" : "utf-8",
                    "content": next ? (scenario == "wrongHash" ? "<button>替换</button>" : last) : first,
                    "complete": complete, "range": range
                ]
                return (try JSONSerialization.data(withJSONObject: page), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw URLError(.unsupportedURL) })
            let api = ClientResourceAPI(transport: transport, route: scenario == "remote" ? .pairedDevice : .desktop)
            if scenario == "valid" || scenario == "remote" {
                let result = try await api.readHTML("artifact:one", version: version, referenceId: "pin", readId: "html-preview")
                #expect(result.text == first + last)
                #expect(result.hash == hash && result.referenceId == "pin")
            } else {
                await #expect(throws: (any Error).self) {
                    try await api.readHTML("artifact:one", version: version, referenceId: "pin", readId: "html-preview")
                }
            }
        }
    }

    private func detail() throws -> ClientResourceDetail {
        let json = """
        {"schemaVersion":1,"resource":\(Self.item),"versions":[
          {"version":3,"contentHash":"\(PinnedPNG.hash)","byteLength":\(PinnedPNG.data.count),"mimeType":"image/png","approvalStatus":"approved","createdAt":"now"}],
          "references":[{"id":"other","sessionId":"old","version":3,"policy":"fixed"},
                        {"id":"revoked","sessionId":"current","version":3,"policy":"fixed","revokedAt":"now"},
                        {"id":"fixed","logicalSessionId":"logical:one","version":3,"hash":"\(PinnedPNG.hash)","policy":"fixed"}],
          "targets":[],"versionsTruncated":true,"referencesTruncated":false}
        """
        return try JSONDecoder().decode(ClientResourceDetail.self, from: Data(json.utf8))
    }

    @Test func catalogAndVersionSwitchesNeverBorrowRelatedSessionsReferences() throws {
        let detail = try detail()
        let catalog = ClientResourceFocus(id: detail.resource.id, version: 3)
        let selected = try detail.selection(for: catalog)
        let fromOtherVersion = ClientResourceFocus(id: catalog.id, version: 1, hash: "old", referenceId: "old-pin")
        for original in [catalog, fromOtherVersion] {
            let target = detail.fileFocus(for: selected, original: original)
            #expect(target == ClientResourceFocus(id: catalog.id, version: 3, hash: PinnedPNG.hash))
        }
    }

    @Test func pinnedPNGUsesOneReadIDAndVerifiesReassembledBytesOnBothRoutes() async throws {
        let detail = try detail()
        let focus = ClientResourceFocus(id: "artifact:one", version: 3, hash: PinnedPNG.hash, referenceId: "fixed")
        let selected = try detail.selection(for: focus)
        #expect(detail.fileFocus(for: selected, original: focus) == focus)
        for route in [ClientResourceAPI.Route.desktop, .pairedDevice] {
            let prefix = route == .desktop ? "/resources/" : "/client/v1/resources/"
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
                let url = try #require(request.url)
                #expect(url.path.hasPrefix(prefix))
                let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                if url.lastPathComponent == "commands" {
                    let command = try JSONDecoder().decode(ClientInspectorValue.self, from: #require(request.httpBody))
                    #expect(command["action"].text == "export_chunk")
                    #expect(command["version"].number == 3)
                    #expect(command["hash"].text == PinnedPNG.hash)
                    #expect(command["referenceId"].text == "fixed")
                    #expect(command["contentHash"] == .null)
                    let result = #"{"schemaVersion":2,"offset":0,"totalBytes":\#(PinnedPNG.data.count),"contentHash":"\#(PinnedPNG.hash)","fileName":"fixed.png","artifactId":"artifact:one","version":3,"referenceId":"fixed","mimeType":"image/png","dataBase64":"\#(PinnedPNG.data.base64EncodedString())"}"#
                    return (Data(result.utf8), response)
                }
                #expect(url.lastPathComponent == "read")
                let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
                #expect(Set(query.map(\.name)) == ["version", "hash", "referenceId", "offset", "readId"])
                #expect(query.first { $0.name == "referenceId" }?.value == "fixed")
                #expect(query.first { $0.name == "version" }?.value == "3")
                #expect(query.first { $0.name == "hash" }?.value == PinnedPNG.hash)
                #expect(query.first { $0.name == "readId" }?.value == "fixed-read")
                let offsetText = try #require(query.first { $0.name == "offset" }?.value)
                let offset = try #require(Int(offsetText))
                #expect(offset == 0 || offset == 23)
                let part = offset == 0 ? PinnedPNG.data.prefix(23) : PinnedPNG.data.dropFirst(23)
                let json = """
                {"artifactId":"artifact:one","version":3,"referenceId":"fixed","contentHash":"\(PinnedPNG.hash)","mimeType":"image/png",
                 "encoding":"base64","content":"\(part.base64EncodedString())","complete":\(offset != 0),
                 "range":{"offset":\(offset),"nextOffset":\(offset == 0 ? "23" : "null")}}
                """
                return (Data(json.utf8), response)
            }, bytes: { _ in throw URLError(.unsupportedURL) })
            let api = ClientResourceAPI(transport: transport, route: route)
            let bytes = try await api.readImage(focus.id, version: selected, referenceId: focus.referenceId, readId: "fixed-read")
            let exported = try await api.export(detail.resource, selected: selected, referenceId: focus.referenceId)
            #expect(bytes == PinnedPNG.data)
            #expect(try Data(contentsOf: exported.url) == bytes)
        }
    }

    @Test func fileDeliveryContractIncludesStagingAndBoundedExport() throws {
        let endpoint = try #require(ClientSessionOwnershipContract.endpoints.first { $0.route == "resources/:artifactId/commands" })
        #expect(endpoint.requestFields.contains("offset (export_chunk)"))
        #expect(Set(["offset", "nextOffset", "contentHash", "totalBytes"]).isSubset(of: endpoint.responseFields))
        #expect(ClientSessionOwnershipContract.toolConsumers["artifactDynamicTools.mjs"]?.contains("corptie_artifact_stage") == true)
    }

    @Test func downloadChunksVerifyIntegrityAndCleanUpOnBothRoutes() async throws {
        let sample = ProcessInfo.processInfo.environment["CORPTIE_TEST_ARTIFACT_FILE"].map { URL(fileURLWithPath: $0) }
        let owner = try detail().resource
        let bytes = try sample.map { try Data(contentsOf: $0, options: .alwaysMapped) } ?? Data(repeating: 42, count: 860000)
        let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let version = try JSONDecoder().decode(ClientResourceDetail.Version.self, from: Data("""
        {"version":3,"byteLength":\(bytes.count),"mimeType":"text/html","createdAt":"now","approvalStatus":"draft"}
        """.utf8))
        for route in [ClientResourceAPI.Route.desktop, .pairedDevice] {
            for failure in ["", "hash", "network", "range"] {
                let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
                    let url = try #require(request.url)
                    let command = try JSONDecoder().decode(ClientInspectorValue.self, from: #require(request.httpBody))
                    let offset = Int(try #require(command["offset"].number))
                    if offset != 0 {
                        #expect(command["hash"].text == hash)
                        if failure == "network" { throw URLError(.networkConnectionLost) }
                    }
                    let end = min(bytes.count, offset + 768 * 1024)
                    let chunk = bytes[offset..<end]
                    let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
                    let next = end == bytes.count ? "null" : String(end)
                    let actual = failure == "hash" && offset > 0 ? String(repeating: "0", count: 64) : hash
                    let json = """
                    {"schemaVersion":2,"fileName":"video.html","artifactId":"artifact:one","version":3,
                     "contentHash":"\(actual)","mimeType":"text/html","offset":\(failure == "range" ? -1 : offset),
                     "totalBytes":\(bytes.count),"nextOffset":\(next),"dataBase64":"\(chunk.base64EncodedString())"}
                    """
                    return (Data(json.utf8), response)
                }, bytes: { _ in throw URLError(.unsupportedURL) })
                let api = ClientResourceAPI(transport: transport, route: route)
                if !failure.isEmpty {
                    await #expect(throws: (any Error).self) { try await api.export(owner, selected: version) }
                    continue
                }
                var exported: ClientResourceExport? = try await api.export(owner, selected: version)
                let url = try #require(exported?.url)
                #expect(try Data(contentsOf: url, options: .alwaysMapped) == bytes)
                exported = nil
                #expect(!FileManager.default.fileExists(atPath: url.path))
            }
        }
    }

    @Test func rejectsStaleFocusCorruptionRevocationAndNonAdvancingPages() async throws {
        let detail = try detail()
        for rejected in [ClientResourceFocus(id: "artifact:other", version: 3),
                         .init(id: "artifact:one", version: 2), .init(id: "artifact:one", version: 3, hash: "wrong"),
                         .init(id: "artifact:one", version: 3, projectId: "unrelated"),
                         .init(id: "artifact:one", version: 3, referenceId: "revoked")] {
            #expect(throws: ClientConnectionError.self) { try detail.selection(for: rejected) }
        }
        let selected = try #require(detail.versions.first)
        let withdrawn = ClientResourceFocus(id: "artifact:one", version: 3, hash: PinnedPNG.hash, referenceId: "revoked")
        #expect(detail.fileFocus(for: selected, original: withdrawn) == withdrawn)
        for defect in ["reference", "artifact", "version", "hash", "bytes", "offset", "empty", "denied", "partial"] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
                let url = try #require(request.url)
                let response = HTTPURLResponse(url: url, statusCode: defect == "denied" ? 403 : 200, httpVersion: nil, headerFields: nil)!
                if defect == "denied" { return (Data(#"{"code":"RESOURCE_REVOKED"}"#.utf8), response) }
                var data = PinnedPNG.data
                if defect == "bytes" { data[0] ^= 1 }
                let json = """
                {"artifactId":"\(defect == "artifact" ? "artifact:other" : "artifact:one")","version":\(defect == "version" ? 4 : 3),
                 "referenceId":"\(defect == "reference" ? "other" : "fixed")","contentHash":"\(defect == "hash" ? "wrong" : PinnedPNG.hash)","mimeType":"image/png","encoding":"base64",
                 "content":"\(defect == "empty" ? "" : data.base64EncodedString())","complete":\(defect != "partial"),
                 "range":{"offset":\(defect == "offset" ? 1 : 0),"nextOffset":null}}
                """
                return (Data(json.utf8), response)
            }, bytes: { _ in throw URLError(.unsupportedURL) })
            let api = ClientResourceAPI(transport: transport, route: .pairedDevice)
            await #expect(throws: (any Error).self) {
                try await api.readImage("artifact:one", version: selected, referenceId: "fixed", readId: "fixed-read")
            }
        }
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
            let json = #"{"schemaVersion":1,"items":[],"hasMore":true,"nextCursor":"stuck"}"#
            return (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        await #expect(throws: ClientConnectionError.self) {
            try await ClientResourceAPI(transport: transport, route: .desktop).list(cursor: "stuck")
        }
    }

    @Test func continuationCannotSwitchTheGrantEstablishedByTheFirstPage() async throws {
        let resource = try detail()
        let version = try #require(resource.versions.first)
        for route in [ClientResourceAPI.Route.desktop, .pairedDevice] {
            let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
                let url = try #require(request.url)
                let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
                let first = query.first { $0.name == "offset" }?.value == "0"
                #expect(query.first { $0.name == "referenceId" }?.value == (first ? nil : "fixed"))
                let bytes = first ? PinnedPNG.data.prefix(20) : PinnedPNG.data.dropFirst(20)
                let json = """
                {"artifactId":"artifact:one","version":3,"referenceId":"\(first ? "fixed" : "other")",
                 "contentHash":"\(PinnedPNG.hash)","encoding":"base64","mimeType":"image/png","content":"\(bytes.base64EncodedString())",
                 "range":{"offset":\(first ? 0 : 20),"nextOffset":\(first ? "20" : "null")},"complete":\(!first)}
                """
                return (Data(json.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw URLError(.unsupportedURL) })
            let api = ClientResourceAPI(transport: transport, route: route)
            await #expect(throws: ClientConnectionError.self) {
                try await api.readImage("artifact:one", version: version, readId: "read-fixed")
            }
        }
    }

    @Test func firstPageHashProtectsHistoricalVersionsWithoutMetadataHash() async throws {
        let resource = try detail()
        var version = try #require(resource.versions.first)
        version.contentHash = nil
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
            let url = try #require(request.url)
            let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
            let first = query.first { $0.name == "offset" }?.value == "0"
            #expect(query.first { $0.name == "hash" }?.value == (first ? nil : PinnedPNG.hash))
            var second = Data(PinnedPNG.data.dropFirst(20))
            second[second.startIndex] ^= 1
            let bytes = first ? Data(PinnedPNG.data.prefix(20)) : second
            let json = """
            {"artifactId":"artifact:one","version":3,"contentHash":\(first ? "\"\(PinnedPNG.hash)\"" : "null"),
             "encoding":"base64","mimeType":"image/png","content":"\(bytes.base64EncodedString())",
             "range":{"offset":\(first ? 0 : 20),"nextOffset":\(first ? "20" : "null")},"complete":\(!first)}
            """
            return (Data(json.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        let api = ClientResourceAPI(transport: transport, route: .desktop)
        await #expect(throws: URLError.self) {
            try await api.readImage("artifact:one", version: version, readId: "read-legacy")
        }
    }

    @Test func onlyExactOwnerSelectsAReferenceAndProjectSharingSurvives() throws {
        let json = """
        {"artifactId":"artifact:one","currentVersion":4,"approvedVersion":3,"visibility":"session_private",
         "references":[{"taskId":"old","pinnedVersion":1,"referenceId":"task-only"},
         {"logicalSessionId":"logical:old","sessionId":"display","pinnedVersion":1,"referenceId":"wrong"},
         {"logicalSessionId":"logical:one","pinnedVersion":1,"referenceId":"revoked","revokedAt":"now"},
         {"logicalSessionId":"logical:one","pinnedVersion":2,"referenceId":"fixed","pinnedHash":"\(PinnedPNG.hash)"}]}
        """
        let artifact = try JSONDecoder().decode(ClientInspectorValue.self, from: Data(json.utf8))
        let pin = ConversationInspectorPolicy.artifactFocus(artifact, logicalID: "logical:one", sessionID: "display")
        #expect(pin == .init(id: "artifact:one", version: 2, hash: PinnedPNG.hash, referenceId: "fixed"))
        #expect(ConversationInspectorPolicy.artifactFocus(artifact, logicalID: nil, sessionID: "display") == nil)
        #expect(ConversationInspectorPolicy.artifactFocus(artifact, logicalID: "logical:other", sessionID: "display") == nil)
        let project = try JSONDecoder().decode(ClientInspectorValue.self,
            from: Data(json.replacingOccurrences(of: "session_private", with: "project_private").utf8))
        let shared = ConversationInspectorPolicy.artifactFocus(project, logicalID: "logical:other", sessionID: "other")
        #expect(shared?.version == 3)
        #expect(shared?.referenceId == nil)
        #expect(ConversationInspectorPolicy.matchesArtifactOwner(logicalID: "logical:one", sessionID: "display",
            referenceLogicalID: nil, referenceSessionID: "display"))
    }

    @Test func pinSurvivesSnapshotHistoryOverlapDeltaReplayAndCheckpoint() throws {
        func value(_ json: String) throws -> SyncValue { try JSONDecoder().decode(SyncValue.self, from: Data(json.utf8)) }
        let pin = #"{"managedPath":"images/one.png","artifactId":"artifact:one","referenceId":"fixed","version":3,"contentHash":"\#(PinnedPNG.hash)","pixelWidth":1,"pixelHeight":1}"#
        var projection = SessionSyncProjection(id: "logical:one")
        let frame = try value("""
        {"type":"snapshot","revision":"41","snapshot":{"items":[{"id":"m","type":"userMessage","text":"now","images":[\(pin)]}],"nextBefore":"before-m"}}
        """)
        _ = try projection.apply(frame, scope: "session")
        #expect(projection.view.before == "before-m")
        let page = try value("""
        {"schemaVersion":1,"sessionId":"logical:one","hasEarlier":false,"items":[
          {"id":"old","type":"userMessage","text":"old","images":[{"managedPath":"images/legacy.png"}]},
          {"id":"m","type":"userMessage","text":"stale"}]}
        """).decode(ClientMessagePage.self)
        projection.prepend(page)
        #expect(projection.view.before == nil)
        let delta = try value("""
        {"type":"delta","baseRevision":"41","revision":"42","changes":[{"revision":"42","ops":[
          {"op":"message.upsert","messageId":"next","turnId":"t","role":"user","phase":"final","text":"later","item":{"images":[\(pin)]}}]}]}
        """)
        let changed = try projection.apply(delta, scope: "session")
        let replay = try projection.apply(delta, scope: "session")
        #expect(changed && !replay)
        let checkpoint = try #require(projection.checkpoint)
        let restored = try SessionSyncProjection(checkpoint: checkpoint)
        #expect(restored.view.messages.map(\.id) == ["old", "m", "next"])
        #expect(restored.view.messages.first?.images.first?.referenceId == nil)
        for message in restored.view.messages.dropFirst() {
            let copy = try JSONDecoder().decode(ClientMessage.self, from: JSONEncoder().encode(message))
            let image = ClientImportedImage(messageImage: try #require(copy.images.first))
            #expect(image.managedPath == "images/one.png")
            #expect(image.referenceId == "fixed")
            #expect(image.artifactId == "artifact:one")
            #expect(image.version == 3)
            #expect(image.contentHash == PinnedPNG.hash)
        }
    }
}

enum PinnedPNG {
    static let data = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")!
    static let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}
