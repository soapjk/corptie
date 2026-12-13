import Foundation
import CryptoKit
import Testing
@testable import CorptieClientCore

struct ClientImageDownloadTests {
    @Test func managedImageForResendRejectsChangedPNGAndKeepsTheOriginalGrant() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let pin = try #require(ClientMessageImageResource.Pin(referenceId: "artifact_reference:fixed",
            artifactId: "artifact:one", version: 1, contentHash: PinnedPNG.hash))
        for altered in [false, true] {
            let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
                let url = try #require(request.url)
                let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
                #expect(query.contains(.init(name: "referenceId", value: "artifact_reference:fixed")))
                #expect(query.contains(.init(name: "contentHash", value: PinnedPNG.hash)))
                var bytes = PinnedPNG.data
                if altered { bytes[0] ^= 1 }
                return (bytes, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "image/png"])!)
            }, bytes: { _ in throw URLError(.unsupportedURL) }))
            if altered {
                await #expect(throws: URLError.self) { try await api.image(sessionId: "logical:one", managedPath: "one", pin: pin) }
            } else {
                let original = try await api.image(sessionId: "logical:one", managedPath: "one", pin: pin)
                #expect(original?.data == PinnedPNG.data)
            }
        }
    }

    @Test func inspectorRejectsPageFromAnotherGrantVersionOrOffset() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let fields: [String: ClientInspectorValue] = ["id": .string("artifact:one"), "referenceId": .string("artifact_reference:fixed"),
            "version": .number(1), "contentHash": .string(PinnedPNG.hash), "offset": .number(4), "readId": .string("document-1234")]
        for changed in ["", "artifactId", "referenceId", "version", "contentHash", "offset", "nextOffset"] {
            var page: [String: Any] = ["artifactId": "artifact:one", "referenceId": "artifact_reference:fixed",
                "version": 1, "contentHash": PinnedPNG.hash, "complete": false, "content": "abcd", "encoding": "text",
                "range": ["offset": changed == "offset" ? 0 : 4, "byteLength": 4, "nextOffset": changed == "nextOffset" ? 9 : 8]]
            if changed == "version" { page[changed] = 2 }
            if ["artifactId", "referenceId", "contentHash"].contains(changed) { page[changed] = "wrong" }
            let data = try JSONSerialization.data(withJSONObject: page)
            let api = ClientInspectorAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
                let url = try #require(request.url)
                #expect(url.path.hasSuffix("/sessions/logical:one/inspector/read"))
                return (data, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw URLError(.unsupportedURL) }))
            if changed.isEmpty {
                let result = try await api.read(sessionID: "logical:one", resource: "artifact", parameters: fields)
                #expect(result["range"]["nextOffset"].number == 8)
            } else {
                await #expect(throws: ClientConnectionError.self) {
                    try await api.read(sessionID: "logical:one", resource: "artifact", parameters: fields)
                }
            }
        }
    }

    @Test func managedOriginalBindsExpectedPinWithoutSendingClientAuthority() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint, data: { _ in throw URLError(.unsupportedURL) },
            bytes: { request in
                let url = try #require(request.url)
                let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
                #expect(Set(query.map(\.name)) == ["path", "variant", "artifactId", "referenceId", "version", "contentHash"])
                #expect(query.first { $0.name == "referenceId" }?.value == "artifact_reference:fixed")
                #expect(query.first { $0.name == "contentHash" }?.value == PinnedPNG.hash)
                #expect(url.path.hasSuffix("/logical:one/images"))
                let stream = AsyncThrowingStream<Data, Error> { $0.yield(PinnedPNG.data); $0.finish() }
                return (BackendByteStream(chunks: stream), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                    headerFields: ["Content-Length": String(PinnedPNG.data.count)])!)
            }))
        func resource(hash: String) -> ClientMessageImageResource {
            .init(sessionID: "logical:one", sourceItemID: "m", source: .managed(path: "one.png"),
                  pin: ClientMessageImageResource.Pin(referenceId: "artifact_reference:fixed", artifactId: "artifact:one", version: 3, contentHash: hash))
        }
        for route in [ClientSessionAPI.MessageImageRoute.paired, .desktop] {
            let data = try await api.messageImage(resource(hash: PinnedPNG.hash), route: route)
            #expect(data == PinnedPNG.data)
            await #expect(throws: URLError.self) { try await api.messageImage(resource(hash: "bad"), route: route) }
        }
    }

    @Test func fixedPNGDownloadsOnDesktopAndPairedWithoutSwitchingMessageOrOwner() async throws {
        let destination = "artifact:one?version=3&hash=\(PinnedPNG.hash)"
        let image = ClientMessageImageResource(sessionID: "logical:owner", sourceItemID: "reply",
                                               source: .messageReference(destination: destination))
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        for route in [ClientSessionAPI.MessageImageRoute.desktop, .paired] {
            let prefix = route == .desktop ? "/sessions/" : "/client/v1/sessions/"
            let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint,
                data: { _ in throw URLError(.unsupportedURL) }, bytes: { request in
                    let url = try #require(request.url)
                    #expect(url.path == prefix + "logical:owner/resources")
                    let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
                    #expect(query.contains(.init(name: "itemId", value: "reply")))
                    #expect(query.contains(.init(name: "path", value: destination)))
                    #expect(query.contains(.init(name: "variant", value: "original")))
                    let chunks = AsyncThrowingStream<Data, Error> { $0.yield(PinnedPNG.data); $0.finish() }
                    return (BackendByteStream(chunks: chunks), HTTPURLResponse(url: url, statusCode: 200,
                        httpVersion: nil, headerFields: ["Content-Length": String(PinnedPNG.data.count)])!)
                }))
            let transfer = try #require(ClientImageTransfer(resource: image))
            let result = try await api.messageImage(image, transfer: transfer, route: route)
            #expect(result == PinnedPNG.data)
            for wrong in [
                ClientMessageImageResource(sessionID: "logical:old", sourceItemID: "reply", source: image.source),
                .init(sessionID: image.sessionID, sourceItemID: "other", source: image.source),
                .init(sessionID: image.sessionID, sourceItemID: "reply", source: .messageReference(destination: "artifact:old")),
                image.withVariant(.preview)
            ] {
                await #expect(throws: URLError.self) { try await api.messageImage(wrong, transfer: transfer, route: route) }
            }
        }
    }

    @Test func revokedResumeDropsPartialBytesAndNeverFallsBackToAnotherSource() async throws {
        let image = ClientMessageImageResource(sessionID: "logical:owner", sourceItemID: "reply",
            source: .messageReference(destination: "artifact:one?version=3&hash=\(PinnedPNG.hash)"))
        let transfer = try #require(ClientImageTransfer(resource: image))
        let url = URL(string: "http://127.0.0.1")!
        _ = try transfer.begin(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
            headerFields: ["Content-Length": String(PinnedPNG.data.count)])!)
        try transfer.append(PinnedPNG.data.prefix(16))
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: try BackendEndpoint(url),
            data: { _ in throw URLError(.unsupportedURL) }, bytes: { request in
                #expect(request.value(forHTTPHeaderField: "Range") == "bytes=16-")
                #expect(request.value(forHTTPHeaderField: "If-Range") == "\"\(PinnedPNG.hash)\"")
                let stream = AsyncThrowingStream<Data, Error> { $0.yield(Data(#"{"code":"RESOURCE_REVOKED"}"#.utf8)); $0.finish() }
                return (BackendByteStream(chunks: stream), HTTPURLResponse(url: request.url!, statusCode: 403,
                    httpVersion: nil, headerFields: nil)!)
            }))
        await #expect(throws: ClientServiceFailure.self) { try await api.messageImage(image, transfer: transfer) }
        #expect(transfer.complete().isEmpty)
        #expect(transfer.prepare(URLRequest(url: url)).value(forHTTPHeaderField: "Range") == nil)
    }

    @Test func historicalImageIsUnpinnedButPartialAndAmbiguousLinksAreRejected() throws {
        func image(_ link: String) -> ClientMessageImageResource {
            .init(sessionID: "logical:owner", sourceItemID: "reply", source: .messageReference(destination: link))
        }
        #expect(try image("artifact:old").artifactHash() == nil)
        for link in ["artifact:a?version=2", "artifact:a?hash=\(PinnedPNG.hash)", "artifact:a?version=2&hash=bad",
                     "artifact:a?version=2&version=3&hash=\(PinnedPNG.hash)", "artifact://host/file", "artifact:a#fragment"] {
            #expect(throws: URLError.self) { try image(link).artifactHash() }
            #expect(ClientImageTransfer(resource: image(link)) == nil)
        }
    }

    @Test func previewsNeverFetchRemoteOriginalsOrAcceptLegacyBytes() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint,
            data: { _ in throw URLError(.unsupportedURL) }, bytes: { request in
                #expect(URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.contains(.init(name: "variant", value: "preview")) == true)
                let chunks = AsyncThrowingStream<Data, Error> { $0.yield(Data([1,2,3])); $0.finish() }
                return (BackendByteStream(chunks: chunks), HTTPURLResponse(url: request.url!, statusCode: 200,
                    httpVersion: nil, headerFields: ["Content-Length":"3"])!)
            }))
        let preview = ClientMessageImageResource(sessionID: "s", sourceItemID: "m", source: .managed(path: "owned"), variant: .preview)
        await #expect(throws: URLError.self) { try await api.messageImage(preview) }
        let remote = ClientMessageImageResource(sessionID: "s", sourceItemID: "m", source: .publicRemote(url: URL(string: "https://invalid.invalid/original")!), variant: .preview)
        await #expect(throws: URLError.self) { try await api.messageImage(remote) }
        #expect(ClientImageTransfer(resource: preview) == nil)
    }

    @Test func immutableImageResumesVerifiedOffsetAndChecksHash() async throws {
        let data = Data(repeating: 37, count: 32_768)
        let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        let resource = ClientMessageImageResource(sessionID: "s", sourceItemID: "m",
            source: .messageReference(destination: "artifact:a?version=1&hash=\(hash)"))
        let transfer = try #require(ClientImageTransfer(resource: resource))
        let probe = DownloadProbe(data: data, hash: hash)
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint,
            data: { _ in throw URLError(.unsupportedURL) }, bytes: { try await probe.read($0) }))
        await #expect(throws: URLError.self) { try await api.messageImage(resource, transfer: transfer) }
        let result = try await api.messageImage(resource, transfer: transfer)
        #expect(result == data)
        #expect(await probe.ranges == [nil, "bytes=16384-"])
    }

    @Test func invalidResumeHeadersCannotSpliceBytesAndLegacyResponseRestarts() throws {
        let hash = String(repeating: "a", count: 64)
        let resource = ClientMessageImageResource(sessionID: "s", sourceItemID: "m",
            source: .messageReference(destination: "artifact:a?version=1&hash=\(hash)"))
        let transfer = try #require(ClientImageTransfer(resource: resource))
        let url = URL(string: "http://127.0.0.1/image")!
        _ = try transfer.begin(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
            headerFields: ["Content-Length": "4"])!)
        try transfer.append(Data([1, 2]))
        #expect(transfer.prepare(URLRequest(url: url)).value(forHTTPHeaderField: "Range") == "bytes=2-")
        #expect(throws: URLError.self) {
            try transfer.begin(HTTPURLResponse(url: url, statusCode: 206, httpVersion: nil,
                headerFields: ["Content-Length": "2", "Content-Range": "bytes 1-2/4", "ETag": "\"\(hash)\""])!)
        }
        #expect(try transfer.begin(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
            headerFields: ["Content-Length": "4"])!) == 0)
        try transfer.append(Data([3, 4, 5, 6]))
        #expect(transfer.complete() == Data([3, 4, 5, 6]))
    }

    @Test func truncatedBodyDoesNotReportSuccess() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let transport = BackendTransport(endpoint: endpoint, data: { _ in throw URLError(.unsupportedURL) }, bytes: { request in
            let stream = AsyncThrowingStream<Data, Error> { c in c.yield(Data([1, 2])); c.finish() }
            return (BackendByteStream(chunks: stream), HTTPURLResponse(url: request.url!, statusCode: 200,
                httpVersion: nil, headerFields: ["Content-Length": "3"])!)
        })
        await #expect(throws: URLError.self) { try await transport.imageData(for: endpoint.request(path: ["image"])) }
    }

    @Test func hashMismatchIsRejected() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let transport = BackendTransport(endpoint: endpoint, data: { _ in throw URLError(.unsupportedURL) }, bytes: { request in
            let stream = AsyncThrowingStream<Data, Error> { c in c.yield(Data([1])); c.finish() }
            return (BackendByteStream(chunks: stream), HTTPURLResponse(url: request.url!, statusCode: 200,
                httpVersion: nil, headerFields: ["Content-Length": "1"])!)
        })
        let resource = ClientMessageImageResource(sessionID: "s", sourceItemID: "m",
            source: .messageReference(destination: "artifact:a?version=1&hash=\(String(repeating: "0", count: 64))"))
        await #expect(throws: URLError.self) { try await ClientSessionAPI(transport: transport).messageImage(resource) }
    }
}

private actor DownloadProbe {
    let data: Data
    let hash: String
    var ranges: [String?] = []
    init(data: Data, hash: String) { self.data = data; self.hash = hash }
    func read(_ request: URLRequest) throws -> (BackendByteStream, HTTPURLResponse) {
        let range = request.value(forHTTPHeaderField: "Range")
        ranges.append(range)
        let first = ranges.count == 1
        let chunk = first ? data.prefix(16_384) : data.suffix(16_384)
        let stream = AsyncThrowingStream<Data, Error> { c in
            c.yield(Data(chunk))
            if first { c.finish(throwing: URLError(.networkConnectionLost)) } else { c.finish() }
        }
        var headers = ["Content-Length": first ? "32768" : "16384", "ETag": "\"\(hash)\""]
        if !first { headers["Content-Range"] = "bytes 16384-32767/32768" }
        return (BackendByteStream(chunks: stream), HTTPURLResponse(url: request.url!, statusCode: first ? 200 : 206,
            httpVersion: nil, headerFields: headers)!)
    }
}
