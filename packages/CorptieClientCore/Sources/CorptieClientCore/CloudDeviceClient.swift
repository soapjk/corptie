import Foundation

/// Cloud profile, with a read-only fallback to legacy OpenID UserInfo. No OAuth credentials,
/// device names or model-provider identities are part of this value.
public struct CloudAccountProfile: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let name: String?
    public let email: String?
    public let emailVerified: Bool?
    public let picture: String?
    public let createdAt: String?

    private enum CodingKeys: String, CodingKey {
        case id = "sub", name, email, picture
        case emailVerified = "email_verified"
        case createdAt = "created_at"
    }

    public static let jpegPrefix = "data:image/jpeg;base64,"

    public static func jpegData(_ value: String?) -> Data? {
        guard let value, value.hasPrefix(jpegPrefix), value.utf8.count <= 60_023,
              let data = Data(base64Encoded: String(value.dropFirst(jpegPrefix.count))),
              data.starts(with: [0xff, 0xd8]), data.suffix(2).elementsEqual([0xff, 0xd9]) else { return nil }
        return data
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
        if let jpeg = Self.jpegData(picture) { return jpeg }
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
    public enum Kind: String, Codable, Sendable {
        case mac, mobile, windows, unknown

        public init(from decoder: Decoder) throws {
            self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }

    public struct RelayAccess: Codable, Equatable, Sendable {
        public let host: String?
        public let client: [String]?
    }
    public private(set) var relay: RelayAccess? = nil
    // Older directories omit presence. In that case the relay resolves reachability.
    public private(set) var hostOnline: Bool? = nil
    public var isReachableHost: Bool { isDesktopHost && revokedAt == nil && hostOnline != false }
    public var isAccountHost: Bool { relay?.host == "account" }
    public var usesWorkspaceRelay: Bool { relay?.host == "approval" }
    public var isDesktopHost: Bool { isAccountHost || usesWorkspaceRelay }
    public var canAccessAccountHosts: Bool { relay?.client?.contains("account") == true }

    public let id: UUID
    public let kind: Kind
    public let formFactor: String?
    public private(set) var deviceIcon: DeviceIcon? = nil
    public var displayIcon: DeviceIcon {
        DeviceIcon.accountIcon(kind: kind, reported: deviceIcon, formFactor: formFactor)
    }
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
    public let deviceIcon = DeviceIcon.local
    public let id: UUID
    public let kind: CloudDevice.Kind
    public let formFactor: String?
    public let displayName: String
    public let publicKeyAlgorithm: String
    public let publicKey: String
    fileprivate var renewal: DeviceRenewal?

    public init(id: UUID, kind: CloudDevice.Kind, displayName: String, publicKey: String, formFactor: String? = nil) {
        self.id = id
        self.kind = kind
        self.formFactor = kind == .mobile ? formFactor : nil
        self.displayName = displayName
        self.publicKeyAlgorithm = "X25519"
        self.publicKey = publicKey
    }
}

public struct CloudDeviceClient: Sendable {
    private let transport: BackendTransport
    public typealias AccessRenewal = @Sendable () async throws -> String
    private let renewAccess: AccessRenewal?
    private let configuration: URLSessionConfiguration

    public init(endpoint: BackendEndpoint, accessToken: String, configuration: URLSessionConfiguration = .ephemeral,
                renewAccess: AccessRenewal? = nil) throws {
        self.renewAccess = renewAccess
        self.configuration = configuration.copy() as! URLSessionConfiguration
        transport = try BackendTransport(endpoint: endpoint, bearerToken: accessToken, deviceBound: true, configuration: configuration)
    }

    private func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do { return try await transport.data(for: request) }
        catch {
            let failure = error as? ClientServiceFailure
            guard let renewAccess, !CloudDeviceManagement.loginExpired(error),
                  failure?.statusCode == 401 || error as? ClientConnectionError == .httpStatus(401),
                  failure?.code != "INVALID_DEVICE_PROOF" else { throw error }
            try Task.checkCancellation()
            let fresh = try await renewAccess()
            // One read may be repeated with a new proof. Never replay a write.
            guard request.httpMethod == "GET", failure?.code == "ACCESS_EXPIRED" else { throw error }
            try Task.checkCancellation()
            let renewed = try BackendTransport(endpoint: transport.endpoint, bearerToken: fresh, deviceBound: true, configuration: configuration)
            return try await renewed.data(for: request)
        }
    }

    public var accountEndpoint: BackendEndpoint { transport.endpoint }

    /// Copies of a client share its authorization. A refreshed credential
    /// creates a different client, even on the same device.
    public func sharesAuthorization(with other: Self) -> Bool {
        transport === other.transport
    }

    public func accountProfile() async throws -> CloudAccountProfile {
        var request = try transport.endpoint.request(path: ["v1", "account"])
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, _) = try await send(request)
        let profile = try JSONDecoder().decode(CloudAccountProfile.self, from: data)
        guard !profile.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ClientConnectionError.invalidResponse
        }
        return profile
    }

    public func updateAccountProfile(subject: String, name: String, picture: String?,
                                     changesPicture: Bool) async throws -> CloudAccountProfile {
        var request = try transport.endpoint.request(path: ["v1", "account"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body: [String: String?] = ["subject": subject, "name": name]
        // Omission preserves the current avatar. Explicit null removes it.
        if changesPicture { body.updateValue(picture, forKey: "picture") }
        let encoder = JSONEncoder()
        encoder.outputFormatting = .withoutEscapingSlashes
        request.httpBody = try encoder.encode(body)
        let (data, _) = try await send(request)
        let receipt = try JSONDecoder().decode(CloudAccountProfile.self, from: data)
        guard receipt.id == subject, receipt.name == name,
              (changesPicture && picture != nil) || (receipt.picture ?? "") == (picture ?? "") else {
            throw ClientConnectionError.invalidResponse
        }
        return receipt
    }

    public func list() async throws -> [CloudDevice] {
        let request = try transport.endpoint.request(path: ["v1", "devices"])
        let (data, _) = try await send(request)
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
        let (data, _) = try await send(request)
        return try Self.makeDecoder().decode(RegistrationResponse.self, from: data)
    }

    public enum Directory: Sendable {
        case registered([CloudDevice])
        case registrationRequiresLogin([CloudDevice]?)
    }

    /// The account directory remains readable when this installation cannot
    /// register. Never treat a read-only list as authorization to start a relay.
    public func registerAndList(_ input: CloudDeviceRegistration) async throws -> Directory {
        do {
            let current = try await register(input)
            // The role-aware directory always returns an object, including {}
            // for a device without relay rights. A pre-role receipt omits it.
            guard current.relay != nil else { throw ClientUpdateRequired(target: .cloud) }
        } catch let error as ClientServiceFailure where
            (error.statusCode == 403 && error.code == "DEVICE_SESSION_BOUND") ||
            (error.statusCode == 409 && error.code == "DEVICE_CONFLICT") {
            try Task.checkCancellation()
            let directory = try? await list()
            try Task.checkCancellation()
            return .registrationRequiresLogin(directory)
        }
        try Task.checkCancellation()
        return .registered(try await list())
    }

    public func revoke(_ id: UUID) async throws -> CloudDevice {
        var request = try transport.endpoint.request(path: ["v1", "devices", id.uuidString.lowercased()])
        request.httpMethod = "DELETE"
        let (data, _) = try await send(request)
        return try Self.makeDecoder().decode(DeviceEnvelope.self, from: data).device
    }

    public func signOut() async throws {
        struct Receipt: Decodable { let success: Bool }
        var request = try transport.endpoint.request(path: ["v1", "account", "authorization"])
        request.httpMethod = "DELETE"
        let (data, _) = try await send(request)
        guard try JSONDecoder().decode(Receipt.self, from: data).success else {
            throw ClientConnectionError.invalidResponse
        }
    }

    public func revokeCurrent() async throws -> CloudDevice {
        var request = try transport.endpoint.request(path: ["v1", "devices", "current"])
        request.httpMethod = "DELETE"
        let (data, _) = try await send(request)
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
