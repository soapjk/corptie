import Foundation

public struct CloudOfflineLANGrant: Decodable, Sendable {
    public let address: String
    public let certificate: String
    public let serverId: String
    public let deviceId: String
    public let accessToken: String
    public let refreshToken: String
    public let accessExpiresAt: Double
    public let refreshExpiresAt: Double
    public let cloudValidatedAt: Double
}

public struct ClientDeviceIdentity: Decodable, Sendable {
    public let deviceId: String
    public let serverId: String
    public let cloudMacID: UUID?
    public let hostCertificate: String?
}

public struct ClientDeviceConnectionAPI: Sendable {
    private let transport: BackendTransport

    public init(transport: BackendTransport) { self.transport = transport }

    private func identityData(connectionID: UUID? = nil, timeout: TimeInterval? = nil, routeInfo: Bool = false) async throws -> Data {
        var request = try transport.endpoint.request(path: ["client", "v1", "me"])
        if routeInfo { request.setValue("1", forHTTPHeaderField: "X-Corptie-Route-Info") }
        if let connectionID { request.setValue(connectionID.uuidString, forHTTPHeaderField: "X-Corptie-Connection-ID") }
        if let timeout { request.timeoutInterval = timeout }
        return try await transport.data(for: request).0
    }

    public func identity(connectionID: UUID? = nil) async throws -> ClientDeviceIdentity {
        let data = try await identityData(connectionID: connectionID)
        return try JSONDecoder().decode(ClientDeviceIdentity.self, from: data)
    }

    public func routeIdentity(connectionID: UUID? = nil, timeout: TimeInterval = 4) async throws -> ClientDeviceIdentity {
        let data = try await identityData(connectionID: connectionID, timeout: timeout, routeInfo: true)
        return try JSONDecoder().decode(ClientDeviceIdentity.self, from: data)
    }

    public func probeIdentity(timeout: TimeInterval? = nil) async throws {
        _ = try await identityData(timeout: timeout)
    }

    public func offlineLANGrant() async throws -> CloudOfflineLANGrant {
        var request = try transport.endpoint.request(path: ["client", "v1", "cloud", "offline-lan-grant"])
        request.httpMethod = "POST"
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(CloudOfflineLANGrant.self, from: data)
    }
}

public extension CloudOAuthConfiguration {
    func probeHealth(session: URLSession? = nil) async throws {
        var request = try endpoint.request(path: ["healthz"])
        request.timeoutInterval = 5
        let settings = URLSessionConfiguration.ephemeral
        settings.timeoutIntervalForResource = 5
        let probe = session ?? URLSession(configuration: settings)
        defer { if session == nil { probe.invalidateAndCancel() } }
        let (_, response) = try await probe.data(for: request)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw ClientConnectionError.httpStatus(status)
        }
    }
}
