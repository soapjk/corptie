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

    public func importFile(_ file: URL, sessionID: String, preserveOriginal: Bool) async throws -> ClientImportedImage {
        struct Envelope: Decodable { let image: ClientImportedImage }
        guard file.isFileURL else { throw URLError(.badURL) }
        var request = try endpoint.request(path: ["sessions", sessionID, "images"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "sourcePath": file.path, "preserveOriginal": preserveOriginal
        ])
        let (data, _) = try await BackendTransport(endpoint: endpoint).data(for: request)
        let decoder = JSONDecoder()
        if let image = try? decoder.decode(ClientImportedImage.self, from: data) { return image }
        return try decoder.decode(Envelope.self, from: data).image
    }

    public func removeUnsent(sessionID: String, managedPath: String) async throws {
        var request = try endpoint.request(path: ["sessions", sessionID, "images"])
        request.httpMethod = "DELETE"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["managedPath": managedPath])
        _ = try await BackendTransport(endpoint: endpoint).data(for: request)
    }
}
