import Foundation

public struct ClientImportedImage: Codable, Equatable, Hashable, Identifiable, Sendable {
    public var referenceId: String? = nil
    public var artifactId: String? = nil
    public var version: Int? = nil
    public var contentHash: String? = nil
    public let managedPath: String
    public let originalPath: String?
    public var pixelWidth: Int?
    public var pixelHeight: Int?
    public var id: String { managedPath }

    /// Recover a protected path in an older outbox without turning it into
    /// an unpinned upload. The host still authenticates the path and grant.
    public func validatedPin() throws -> ClientMessageImageResource.Pin? {
        let supplied = pin
        if let supplied { _ = try supplied.validated() }
        guard let marker = managedPath.range(of: "/references/", options: .backwards) else { return supplied }
        guard managedPath.utf8.count <= 1024 else { throw URLError(.badURL) }
        var token = String(managedPath[marker.upperBound...])
            .replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        token += String(repeating: "=", count: (4 - token.count % 4) % 4)
        struct Embedded: Decodable { let artifactId: String, referenceId: String, version: Int, contentHash: String }
        guard let bytes = Data(base64Encoded: token), let value = try? JSONDecoder().decode(Embedded.self, from: bytes),
              let embedded = ClientMessageImageResource.Pin(referenceId: value.referenceId, artifactId: value.artifactId,
                                                           version: value.version, contentHash: value.contentHash),
              supplied == nil || supplied == embedded else { throw URLError(.badURL) }
        _ = try embedded.validated()
        return embedded
    }

    public init(messageImage: ClientMessageImage) {
        self.init(managedPath: messageImage.managedPath, originalPath: nil,
                  pixelWidth: messageImage.pixelWidth, pixelHeight: messageImage.pixelHeight)
        referenceId = messageImage.referenceId
        artifactId = messageImage.artifactId
        version = messageImage.version
        contentHash = messageImage.contentHash
    }

    public init(managedPath: String, originalPath: String?, pixelWidth: Int? = nil, pixelHeight: Int? = nil) {
        self.managedPath = managedPath
        self.originalPath = originalPath
        self.pixelWidth = pixelWidth
        self.pixelHeight = pixelHeight
    }
}

/// Imports a host-local file. SDK callers with a paired or relay connection send image bytes instead.
public struct ClientLocalImageAPI: Sendable {
    private let endpoint: BackendEndpoint

    public init(baseURL: URL) throws {
        let endpoint = try BackendEndpoint(baseURL)
        guard endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        self.endpoint = endpoint
    }

    public func resourceURL(sessionID: String, managedPath: String) throws -> URL? {
        try endpoint.request(path: ["sessions", sessionID, "images"],
                             query: [.init(name: "path", value: managedPath)]).url
    }

    public func importFile(_ file: URL, sessionID: String, preserveOriginal: Bool, pin: ClientMessageImageResource.Pin? = nil) async throws -> ClientImportedImage {
        struct Envelope: Decodable { let image: ClientImportedImage }
        guard file.isFileURL else { throw URLError(.badURL) }
        var request = try endpoint.request(path: ["sessions", sessionID, "images"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: Any] = ["sourcePath": file.path, "preserveOriginal": preserveOriginal]
        if let fixed = try pin?.validated() {
            body["referenceId"] = fixed.reference
            body["artifactId"] = fixed.artifact
            body["version"] = fixed.version
            body["contentHash"] = fixed.hash
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, _) = try await BackendTransport(endpoint: endpoint).data(for: request)
        let decoder = JSONDecoder()
        let image: ClientImportedImage
        if let direct = try? decoder.decode(ClientImportedImage.self, from: data) {
            image = direct
        } else {
            image = try decoder.decode(Envelope.self, from: data).image
        }
        let returned = try image.validatedPin()
        guard pin == nil || returned == pin else { throw ClientConnectionError.invalidResponse }
        return image
    }

    public func removeUnsent(sessionID: String, managedPath: String) async throws {
        var request = try endpoint.request(path: ["sessions", sessionID, "images"])
        request.httpMethod = "DELETE"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["managedPath": managedPath])
        _ = try await BackendTransport(endpoint: endpoint).data(for: request)
    }
}
