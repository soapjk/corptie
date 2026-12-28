import CryptoKit
import Foundation
import Security

public enum CloudOAuthError: Error, Equatable, Sendable {
    case invalidConfiguration
    case invalidCallback
    case stateMismatch
    case authorizationDenied(String)
    case invalidTokenResponse
    case signingUnavailable
}

/// Only an explicit OAuth invalid_grant response invalidates a saved refresh token.
/// A gateway/configuration error must not silently sign the user out.
public enum CloudOAuthRefreshError: Error, Equatable, Sendable {
    case invalidGrant
}

public struct CloudOAuthConfiguration: Equatable, Sendable {
    public let endpoint: BackendEndpoint
    public let clientID: String
    public let redirectURI: URL
    public let scopes: [String]
    public let resource: URL

    public init(endpoint: BackendEndpoint, clientID: String, redirectURI: URL, scopes: [String], resource: URL) throws {
        guard endpoint.baseURL.scheme == "https" || endpoint.isLoopback,
              !clientID.isEmpty, clientID.count <= 256,
              redirectURI.user == nil, redirectURI.password == nil, redirectURI.fragment == nil,
              let redirectScheme = redirectURI.scheme,
              redirectScheme == "corptie" || (redirectScheme == "http" && ["127.0.0.1", "::1", "localhost"].contains(redirectURI.host?.lowercased() ?? "")),
              !scopes.isEmpty, scopes.allSatisfy({ Self.isToken($0) }),
              resource.scheme == "https" || (resource.scheme == "http" && ["127.0.0.1", "::1", "localhost"].contains(resource.host?.lowercased() ?? "")),
              endpoint.contains(resource) else { throw CloudOAuthError.invalidConfiguration }
        self.endpoint = endpoint
        self.clientID = clientID
        self.redirectURI = redirectURI
        self.scopes = Array(Set(scopes)).sorted()
        self.resource = resource
    }

    private static func isToken(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.allSatisfy { byte in
            byte == 0x21 || (0x23...0x5B).contains(byte) || (0x5D...0x7E).contains(byte)
        }
    }
}

public protocol CloudProofStore: Sendable {
    func proofSigner(origin: URL, clientID: String, allowCreation: Bool) throws -> CloudDPoP.Signer
}

public enum CorptieCloudService {
    public static let productionBaseURL = URL(string: "https://corptie.llmay.cn")!
    public static let nativeScopes = [
        "openid", "profile", "email", "offline_access", "devices:read", "devices:write",
        "devices:manage", "connections:read", "connections:write"
    ]

    public static func nativeOAuth(clientID: String, developmentBaseURL: String? = nil,
                                   proofStore: (any CloudProofStore)? = nil) throws -> CloudOAuthConfiguration {
        let baseURL: URL
        if let developmentBaseURL, !developmentBaseURL.isEmpty {
            guard let candidate = URL(string: developmentBaseURL) else { throw CloudOAuthError.invalidConfiguration }
            baseURL = candidate
        } else {
            baseURL = productionBaseURL
        }
        let provider: CloudDPoP.Provider?
        if let proofStore {
            provider = { try proofStore.proofSigner(origin: baseURL, clientID: clientID, allowCreation: $0) }
        } else {
            provider = nil
        }
        let endpoint = try BackendEndpoint(baseURL, proofProvider: provider)
        return try CloudOAuthConfiguration(
            endpoint: endpoint,
            clientID: clientID,
            redirectURI: URL(string: "corptie://oauth/callback")!,
            scopes: nativeScopes,
            resource: endpoint.baseURL.appending(path: "v1")
        )
    }
}

public struct CloudOAuthAuthorization: Equatable, Sendable {
    public let url: URL
    public let verifier: String
    public let state: String

    public init(configuration: CloudOAuthConfiguration) throws {
        try self.init(
            configuration: configuration,
            verifier: Self.randomBase64URL(byteCount: 32),
            state: Self.randomBase64URL(byteCount: 32)
        )
    }

    public init(configuration: CloudOAuthConfiguration, verifier: String, state: String) throws {
        guard (43...128).contains(verifier.utf8.count), Self.isBase64URL(verifier),
              state.utf8.count >= 32, Self.isBase64URL(state) else { throw CloudOAuthError.invalidConfiguration }
        let challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
        var components = URLComponents(
            url: configuration.endpoint.baseURL.appending(path: "api/auth/oauth2/authorize"),
            resolvingAgainstBaseURL: false
        )!
        components.queryItems = [
            URLQueryItem(name: "client_id", value: configuration.clientID),
            URLQueryItem(name: "redirect_uri", value: configuration.redirectURI.absoluteString),
            URLQueryItem(name: "response_type", value: "code"),
            URLQueryItem(name: "scope", value: configuration.scopes.joined(separator: " ")),
            URLQueryItem(name: "resource", value: configuration.resource.absoluteString),
            URLQueryItem(name: "code_challenge", value: challenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "state", value: state)
        ]
        guard let url = components.url else { throw CloudOAuthError.invalidConfiguration }
        self.url = url
        self.verifier = verifier
        self.state = state
    }

    public func code(from callback: URL, configuration: CloudOAuthConfiguration) throws -> String {
        guard Self.sameRedirect(callback, configuration.redirectURI),
              let components = URLComponents(url: callback, resolvingAgainstBaseURL: false) else {
            throw CloudOAuthError.invalidCallback
        }
        let values = Dictionary(grouping: components.queryItems ?? [], by: \.name)
        guard values.values.allSatisfy({ $0.count == 1 }) else { throw CloudOAuthError.invalidCallback }
        guard values["state"]?.first?.value == state else { throw CloudOAuthError.stateMismatch }
        if let error = values["error"]?.first?.value {
            throw CloudOAuthError.authorizationDenied(error)
        }
        guard let code = values["code"]?.first?.value, !code.isEmpty else { throw CloudOAuthError.invalidCallback }
        return code
    }

    private static func randomBase64URL(byteCount: Int) throws -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw CloudOAuthError.invalidConfiguration
        }
        return base64URL(Data(bytes))
    }

    private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static func isBase64URL(_ value: String) -> Bool {
        value.utf8.allSatisfy { (0x41...0x5A).contains($0) || (0x61...0x7A).contains($0) || (0x30...0x39).contains($0) || $0 == 0x2D || $0 == 0x5F }
    }

    private static func sameRedirect(_ callback: URL, _ expected: URL) -> Bool {
        guard let callback = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              let expected = URLComponents(url: expected, resolvingAgainstBaseURL: false) else { return false }
        return callback.scheme?.lowercased() == expected.scheme?.lowercased()
            && callback.host?.lowercased() == expected.host?.lowercased()
            && callback.port == expected.port && callback.path == expected.path
            && callback.user == nil && callback.password == nil && callback.fragment == nil
    }
}

public struct CloudOAuthTokens: Codable, Equatable, Sendable {
    public let accessToken: String
    public let refreshToken: String?
    public let tokenType: String
    public let expiresAt: Date
    public let scope: String

    // A process-local monotonic deadline cannot survive a restart. The saved
    // absolute date remains a scheduling hint; only Cloud decides validity.
    private var deadline: ContinuousClock.Instant?
    private enum CodingKeys: CodingKey { case accessToken, refreshToken, tokenType, expiresAt, scope }

    init(accessToken: String, refreshToken: String?, tokenType: String, expiresAt: Date, scope: String,
         deadline: ContinuousClock.Instant? = nil) {
        self.accessToken = accessToken
        self.refreshToken = refreshToken
        self.tokenType = tokenType
        self.expiresAt = expiresAt
        self.scope = scope
        self.deadline = deadline
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.accessToken == rhs.accessToken && lhs.refreshToken == rhs.refreshToken &&
        lhs.tokenType == rhs.tokenType && lhs.expiresAt == rhs.expiresAt && lhs.scope == rhs.scope
    }

    public var requiresUpgrade: Bool { tokenType == "Bearer" }
    public var isNearExpiry: Bool {
        if let deadline { return deadline <= .now.advanced(by: .seconds(300)) }
        return expiresAt <= Date().addingTimeInterval(300)
    }
}

public struct CloudOAuthTokenClient: Sendable {
    private let configuration: CloudOAuthConfiguration
    private let session: URLSession
    private let now: @Sendable () -> Date
    private static let isolatedSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        return URLSession(configuration: config, delegate: CloudOAuthNoRedirects(), delegateQueue: nil)
    }()

    public init(
        configuration: CloudOAuthConfiguration,
        session: URLSession? = nil,
        now: @escaping @Sendable () -> Date = Date.init
    ) {
        self.configuration = configuration
        self.session = session ?? Self.isolatedSession
        self.now = now
    }

    public func exchange(code: String, verifier: String) async throws -> CloudOAuthTokens {
        try await request([
            "grant_type": "authorization_code", "client_id": configuration.clientID,
            "code": code, "redirect_uri": configuration.redirectURI.absoluteString,
            "code_verifier": verifier, "resource": configuration.resource.absoluteString
        ], priorRefreshToken: nil)
    }

    public typealias UpgradeProof = @Sendable (UUID, Data) throws -> Data

    public func refresh(_ tokens: CloudOAuthTokens, deviceID: UUID? = nil,
                        proof: UpgradeProof? = nil) async throws -> CloudOAuthTokens {
        guard let secret = tokens.refreshToken, !secret.isEmpty else { throw CloudOAuthRefreshError.invalidGrant }
        var fields = ["grant_type": "refresh_token", "client_id": configuration.clientID,
                      "refresh_token": secret, "resource": configuration.resource.absoluteString]
        if tokens.requiresUpgrade {
            guard let deviceID, let proof else { throw CloudOAuthError.invalidConfiguration }
            fields["grant_type"] = "urn:corptie:device-upgrade"
            fields["device_id"] = deviceID.uuidString.lowercased()
            return try await request(fields, priorRefreshToken: secret, upgrade: proof)
        }
        guard tokens.tokenType == "DPoP" else { throw CloudOAuthError.invalidTokenResponse }
        return try await request(fields, priorRefreshToken: secret)
    }

    private func request(_ fields: [String: String], priorRefreshToken: String?,
                         upgrade: UpgradeProof? = nil) async throws -> CloudOAuthTokens {
        var request = try configuration.endpoint.request(path: ["api", "auth", "oauth2", "token"])
        request.timeoutInterval = 15
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var form = URLComponents()
        form.queryItems = fields.sorted(by: { $0.key < $1.key }).map(URLQueryItem.init)
        request.httpBody = form.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B").data(using: .utf8)
        try CloudDPoP.authorize(&request, allowKeyCreation: fields["grant_type"] != "refresh_token",
                                provider: configuration.endpoint.proofProvider)
        try Task.checkCancellation()
        let started = now(), instant = ContinuousClock.now
        let (data, response) = try await session.data(for: request)
        guard data.count <= 65_536 else { throw CloudOAuthError.invalidTokenResponse }
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            if let http = response as? HTTPURLResponse, let update = ClientUpdateRequired.decode(data, status: http.statusCode) {
                throw update
            }
            if priorRefreshToken != nil, (response as? HTTPURLResponse)?.statusCode == 400,
               data.count <= 16_384,
               let failure = try? JSONDecoder().decode(OAuthFailure.self, from: data) {
                if upgrade != nil, failure.error == "unsupported_grant_type" {
                    throw ClientUpdateRequired(target: .cloud)
                }
                if failure.error == "invalid_grant", let reason = failure.reason,
                   ["GRANT_REVOKED", "GRANT_EXPIRED", "GRANT_MISSING"].contains(reason) {
                    throw CloudOAuthRefreshError.invalidGrant
                }
            }
            throw ClientConnectionError.httpStatus((response as? HTTPURLResponse)?.statusCode ?? 0)
        }
        if let upgrade, let challenge = try? JSONDecoder().decode(UpgradeReply.self, from: data).challenge {
            var next = fields
            next["challenge_id"] = challenge.challengeId.uuidString.lowercased()
            next["proof"] = try upgrade(challenge.challengeId, challenge.publicKey).base64EncodedString()
            return try await self.request(next, priorRefreshToken: priorRefreshToken)
        }
        let payload = try JSONDecoder().decode(TokenResponse.self, from: data)
        // An older token endpoint can complete OAuth but cannot issue a
        // sender-bound grant. Never install or use the returned bearer token.
        if payload.tokenType.lowercased() == "bearer", !payload.accessToken.isEmpty, payload.expiresIn > 0 {
            throw ClientUpdateRequired(target: .cloud)
        }
        guard !payload.accessToken.isEmpty, payload.expiresIn > 0,
              payload.tokenType == "DPoP", payload.expiresIn <= 3600,
              let refresh = priorRefreshToken ?? payload.refreshToken, !refresh.isEmpty,
              priorRefreshToken == nil || payload.refreshToken == nil else {
            throw CloudOAuthError.invalidTokenResponse
        }
        return CloudOAuthTokens(
            accessToken: payload.accessToken,
            refreshToken: refresh,
            tokenType: "DPoP",
            expiresAt: started.addingTimeInterval(TimeInterval(payload.expiresIn)),
            scope: payload.scope ?? configuration.scopes.joined(separator: " "),
            deadline: instant.advanced(by: .seconds(payload.expiresIn))
        )
    }
}

public enum CloudEmailError: LocalizedError, Sendable, Equatable {
    case invalidCredentials, unverified, registrationClosed, invalidEmail, invalidPassword
    case rateLimited, unavailable, busy

    public var errorDescription: String? {
        switch self {
        case .invalidCredentials: "邮箱或密码不正确，请重试。"
        case .unverified: "请先验证邮箱，再登录。"
        case .registrationClosed: "暂未开放注册，请使用已有账号登录。"
        case .invalidEmail: "请输入有效的邮箱地址。"
        case .invalidPassword: "密码长度应为 8 到 128 个字符。"
        case .rateLimited: "操作过于频繁，请稍后再试。"
        case .unavailable: "账号服务暂时不可用，请稍后重试。"
        case .busy: "账号操作正在进行，请稍后重试。"
        }
    }
}

extension CloudOAuthTokenClient {
    // The provider signs the original authorization query. Forward it verbatim to
    // the fixed email endpoint. Neither URL from the provider is ever navigated to.
    public func signIn(email: String, password: String) async throws -> CloudOAuthTokens {
        let authorization = try CloudOAuthAuthorization(configuration: configuration)
        let start = try await emailRequest(URLRequest(url: authorization.url))
        guard let location = start.url,
              let page = URL(string: location, relativeTo: configuration.endpoint.baseURL)?.absoluteURL,
              configuration.endpoint.contains(page), page.path == "/auth/sign-in",
              let components = URLComponents(url: page, resolvingAgainstBaseURL: false),
              let query = components.percentEncodedQuery,
              let original = URLComponents(url: authorization.url, resolvingAgainstBaseURL: false)?.queryItems
        else { throw CloudOAuthError.invalidCallback }
        let params = Dictionary(grouping: components.queryItems ?? [], by: \.name)
        // Better Auth repeats ba_param once per signed field. The signature
        // and all authorization values must still be singletons.
        guard params.allSatisfy({ $0.key == "ba_param" || $0.value.count == 1 }),
              params["sig"]?.first?.value?.isEmpty == false,
              original.allSatisfy({ item in
                  let value = params[item.name]?.first?.value
                  return item.name == "scope"
                      ? value?.replacingOccurrences(of: "+", with: " ") == item.value
                      : value == item.value
              }) else { throw CloudOAuthError.invalidCallback }
        try Task.checkCancellation()
        let signedIn = try await postEmail(["sign-in", "email"], [
            "email": email, "password": password, "oauth_query": query
        ])
        guard let destination = signedIn.redirect_uri ?? signedIn.url, let callback = URL(string: destination)
        else { throw CloudOAuthError.invalidCallback }
        let code = try authorization.code(from: callback, configuration: configuration)
        try Task.checkCancellation()
        return try await exchange(code: code, verifier: authorization.verifier)
    }

    public func createAccount(name: String, email: String, password: String) async throws {
        let response = try await postEmail(["sign-up", "email"], [
            "email": email, "name": name, "password": password, "callbackURL": origin + "/auth/verified"
        ])
        guard response.user?.id.isEmpty == false else { throw CloudEmailError.unavailable }
    }

    public func requestPasswordReset(email: String) async throws {
        let response = try await postEmail(["request-password-reset"], [
            "email": email, "redirectTo": origin + "/auth/reset-password"
        ])
        guard response.status == true else { throw CloudEmailError.unavailable }
    }

    public func resendVerification(email: String) async throws {
        let response = try await postEmail(["send-verification-email"], [
            "email": email, "callbackURL": origin + "/auth/verified"
        ])
        guard response.status == true else { throw CloudEmailError.unavailable }
    }

    private var origin: String {
        let url = configuration.endpoint.baseURL.absoluteString
        return url.hasSuffix("/") ? String(url.dropLast()) : url
    }

    private struct EmailReply: Decodable {
        struct User: Decodable { let id: String }
        let user: User?
        let status: Bool?
        let code: String?
        let url: String?
        let redirect_uri: String?
    }

    private func postEmail(_ path: [String], _ fields: [String: String]) async throws -> EmailReply {
        var request = try configuration.endpoint.request(path: ["api", "auth"] + path)
        request.httpMethod = "POST"
        request.setValue(origin, forHTTPHeaderField: "Origin")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(fields)
        return try await emailRequest(request)
    }

    private func emailRequest(_ input: URLRequest) async throws -> EmailReply {
        var request = input
        request.httpShouldHandleCookies = false
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, data.count <= 65_536 else { throw CloudEmailError.unavailable }
        if let update = ClientUpdateRequired.decode(data, status: http.statusCode) { throw update }
        if http.statusCode == 429 { throw CloudEmailError.rateLimited }
        guard let reply = try? JSONDecoder().decode(EmailReply.self, from: data) else { throw CloudEmailError.unavailable }
        guard http.statusCode == 200 else {
            switch reply.code {
            case "EMAIL_NOT_VERIFIED": throw CloudEmailError.unverified
            case "INVALID_EMAIL_OR_PASSWORD", "INVALID_PASSWORD": throw CloudEmailError.invalidCredentials
            case "EMAIL_PASSWORD_SIGN_UP_DISABLED", "SIGN_UP_DISABLED": throw CloudEmailError.registrationClosed
            case "INVALID_EMAIL": throw CloudEmailError.invalidEmail
            case "PASSWORD_TOO_SHORT", "PASSWORD_TOO_LONG": throw CloudEmailError.invalidPassword
            default: throw CloudEmailError.unavailable
            }
        }
        return reply
    }
}

private struct OAuthFailure: Decodable {
    let error: String
    let reason: String?
}

private struct UpgradeReply: Decodable {
    struct Challenge: Decodable {
        let challengeId: UUID
        let publicKey: Data
    }
    let challenge: Challenge
}

private struct TokenResponse: Decodable {
    let accessToken: String
    let refreshToken: String?
    let tokenType: String
    let expiresIn: Int
    let scope: String?

    enum CodingKeys: String, CodingKey {
        case accessToken = "access_token"
        case refreshToken = "refresh_token"
        case tokenType = "token_type"
        case expiresIn = "expires_in"
        case scope
    }
}

final class CloudOAuthNoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? { nil }
}
