import Foundation

/// Claims from Cloud's OpenID UserInfo response. No OAuth credentials,
/// device names or model-provider identities are part of this value.
public struct CloudAccountProfile: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String?
    public let email: String?
    public let emailVerified: Bool?
    public let picture: String?

    private enum CodingKeys: String, CodingKey {
        case id = "sub", name, email, picture
        case emailVerified = "email_verified"
    }

    public static func pictureURL(_ value: String?) -> URL? {
        guard let value, value.utf8.count <= 2048,
              let url = URL(string: value), url.scheme?.lowercased() == "https",
              url.host?.isEmpty == false, url.user == nil, url.password == nil else { return nil }
        return url
    }

    /// A profile picture can be hosted outside Cloud. Never use the bearer
    /// transport or the website's cookie store for such a request.
    public func pictureData() async throws -> Data? {
        guard let url = Self.pictureURL(picture), let host = url.host else { return nil }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        let session = URLSession(configuration: configuration,
            delegate: NoRedirects(host: host, certificate: nil), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.bytes(from: url)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.mimeType?.hasPrefix("image/") == true else { throw ClientConnectionError.invalidResponse }
        let length = http.expectedContentLength
        return try await ClientImageDataCollector.collect(bytes, total: length > 0 ? length : nil,
            progress: { _ in }, maximum: 2 * 1024 * 1024)
    }
}

public struct CloudDevice: Codable, Equatable, Identifiable, Sendable {
    public enum Kind: String, Codable, Sendable { case mac, mobile }

    public let id: UUID
    public let kind: Kind
    public let displayName: String
    public let publicKeyAlgorithm: String
    public let publicKey: String
    public let authEpoch: Int
    public let createdAt: Date
    public let updatedAt: Date
    public let lastSeenAt: Date
    public let revokedAt: Date?
}

public struct CloudDeviceRegistration: Encodable, Equatable, Sendable {
    public let id: UUID
    public let kind: CloudDevice.Kind
    public let displayName: String
    public let publicKeyAlgorithm: String
    public let publicKey: String
    fileprivate var renewal: DeviceRenewal?

    public init(id: UUID, kind: CloudDevice.Kind, displayName: String, publicKey: String) {
        self.id = id
        self.kind = kind
        self.displayName = displayName
        self.publicKeyAlgorithm = "X25519"
        self.publicKey = publicKey
    }
}

public struct CloudDeviceClient: Sendable {
    private let transport: BackendTransport

    public init(endpoint: BackendEndpoint, accessToken: String, configuration: URLSessionConfiguration = .ephemeral) throws {
        transport = try BackendTransport(endpoint: endpoint, bearerToken: accessToken, configuration: configuration)
    }

    public var accountEndpoint: BackendEndpoint { transport.endpoint }

    /// Copies of a client share its authorization. A refreshed credential
    /// creates a different client, even on the same device.
    public func sharesAuthorization(with other: Self) -> Bool {
        transport === other.transport
    }

    public func accountProfile() async throws -> CloudAccountProfile {
        var request = try transport.endpoint.request(path: ["api", "auth", "oauth2", "userinfo"])
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, _) = try await transport.data(for: request)
        let profile = try JSONDecoder().decode(CloudAccountProfile.self, from: data)
        guard !profile.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ClientConnectionError.invalidResponse
        }
        return profile
    }

    public func list() async throws -> [CloudDevice] {
        let request = try transport.endpoint.request(path: ["v1", "devices"])
        let (data, _) = try await transport.data(for: request)
        return try Self.makeDecoder().decode(DeviceList.self, from: data).devices
    }

    public func register(_ input: CloudDeviceRegistration) async throws -> CloudDevice {
        let result = try await registrationResponse(input)
        guard let device = result.device else { throw ClientConnectionError.invalidResponse }
        return device
    }

    /// Only the sign-in flow may request a new authorization for a saved identity.
    /// Legacy servers ignore the extension and still enforce their session binding.
    package func renew(_ registration: CloudDeviceRegistration,
                       prove: @Sendable (UUID, Data) throws -> Data) async throws {
        var input = registration
        input.renewal = DeviceRenewal(step: "begin", challengeId: nil, proof: nil)
        var result = try await registrationResponse(input)
        if let challenge = result.challenge {
            guard result.device == nil, let publicKey = Data(base64Encoded: challenge.publicKey),
                  publicKey.count == 32 else { throw ClientConnectionError.invalidResponse }
            let proof = try prove(challenge.challengeId, publicKey)
            try Task.checkCancellation()
            input.renewal = DeviceRenewal(step: "finish", challengeId: challenge.challengeId.uuidString.lowercased(),
                                          proof: proof.base64EncodedString())
            result = try await registrationResponse(input)
        }
        guard result.challenge == nil, let device = result.device, device.id == input.id,
              device.kind == input.kind, device.publicKeyAlgorithm == input.publicKeyAlgorithm,
              device.publicKey == input.publicKey, device.revokedAt == nil else {
            throw ClientConnectionError.invalidResponse
        }
    }

    private func registrationResponse(_ input: CloudDeviceRegistration) async throws -> RegistrationResponse {
        var request = try transport.endpoint.request(path: ["v1", "devices"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(input)
        let (data, _) = try await transport.data(for: request)
        return try Self.makeDecoder().decode(RegistrationResponse.self, from: data)
    }

    public func revoke(_ id: UUID) async throws -> CloudDevice {
        var request = try transport.endpoint.request(path: ["v1", "devices", id.uuidString.lowercased()])
        request.httpMethod = "DELETE"
        let (data, _) = try await transport.data(for: request)
        return try Self.makeDecoder().decode(DeviceEnvelope.self, from: data).device
    }

    public func revokeCurrent() async throws -> CloudDevice {
        var request = try transport.endpoint.request(path: ["v1", "devices", "current"])
        request.httpMethod = "DELETE"
        let (data, _) = try await transport.data(for: request)
        return try Self.makeDecoder().decode(DeviceEnvelope.self, from: data).device
    }

    private static func makeDecoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { input in
            let value = try input.singleValueContainer().decode(String.self)
            let fractional = ISO8601DateFormatter()
            fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value) { return date }
            throw DecodingError.dataCorruptedError(in: try input.singleValueContainer(), debugDescription: "Invalid ISO-8601 timestamp")
        }
        return decoder
    }
}

private struct DeviceList: Decodable { let devices: [CloudDevice] }
private struct DeviceEnvelope: Decodable { let device: CloudDevice }
private struct DeviceRenewal: Encodable, Equatable, Sendable {
    let step: String
    let challengeId: String?
    let proof: String?
}
private struct RegistrationResponse: Decodable {
    struct Challenge: Decodable {
        let challengeId: UUID
        let publicKey: String
    }
    let device: CloudDevice?
    let challenge: Challenge?
}
