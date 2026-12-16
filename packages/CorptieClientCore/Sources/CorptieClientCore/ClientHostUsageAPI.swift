import Foundation

public struct ClientHostSessionUsage: Decodable, Equatable, Sendable {
    public let account: ClientHostAccountUsage
    public let context: ClientHostContextUsage?
    public func matching(provider: String?, model: String?) -> Self? {
        guard account.provider == provider, account.model == model else { return nil }
        return self
    }
    public var accountFresh: Bool? = nil
    public var accountLoadFailed: Bool? = nil
    public var contextLoadFailed: Bool? = nil
    public var resetForecast: ClientHostForecastSnapshot? = nil

    public init(account: ClientHostAccountUsage, context: ClientHostContextUsage?, accountFresh: Bool? = nil,
                accountLoadFailed: Bool? = nil, contextLoadFailed: Bool? = nil,
                resetForecast: ClientHostForecastSnapshot? = nil) {
        self.account = account
        self.context = context
        self.accountFresh = accountFresh
        self.accountLoadFailed = accountLoadFailed
        self.contextLoadFailed = contextLoadFailed
        self.resetForecast = resetForecast
    }
}

public struct ClientHostAccountUsage: Decodable, Equatable, Sendable {
    public let available: Bool?
    public let provider: String?
    public let model: String?
    public let rateLimits: ClientHostRateLimit?
    public let rateLimitsByLimitId: [String: ClientHostRateLimit]?
    public var rateLimitResetCredits: ClientHostResetCredits? = nil

    public init(available: Bool?, provider: String?, model: String?, rateLimits: ClientHostRateLimit?,
                rateLimitsByLimitId: [String: ClientHostRateLimit]?,
                rateLimitResetCredits: ClientHostResetCredits? = nil) {
        self.available = available
        self.provider = provider
        self.model = model
        self.rateLimits = rateLimits
        self.rateLimitsByLimitId = rateLimitsByLimitId
        self.rateLimitResetCredits = rateLimitResetCredits
    }
}

public struct ClientHostRateLimit: Decodable, Equatable, Sendable {
    public let limitId: String?
    public let limitName: String?
    public let primary: ClientHostRateWindow?
    public let secondary: ClientHostRateWindow?

    public init(limitId: String?, limitName: String?, primary: ClientHostRateWindow?,
                secondary: ClientHostRateWindow?) {
        self.limitId = limitId
        self.limitName = limitName
        self.primary = primary
        self.secondary = secondary
    }
}

public struct ClientHostRateWindow: Decodable, Equatable, Sendable {
    public let usedPercent: Double?
    public let windowDurationMins: Int?
    public let resetsAt: Double?

    public init(usedPercent: Double?, windowDurationMins: Int?, resetsAt: Double?) {
        self.usedPercent = usedPercent
        self.windowDurationMins = windowDurationMins
        self.resetsAt = resetsAt
    }
}

public struct ClientHostResetCredits: Decodable, Equatable, Sendable {
    public let availableCount: Int
    public let credits: [ClientHostResetCredit]?

    public func availableExpirationDates(now: Date = .now) -> [Date] {
        (credits ?? [])
            .filter { $0.status == "available" }
            .compactMap(\.expiresAt)
            .filter { $0.isFinite && $0 > now.timeIntervalSince1970 }
            .map(Date.init(timeIntervalSince1970:))
            .sorted()
    }

    public init(availableCount: Int, credits: [ClientHostResetCredit]?) {
        self.availableCount = availableCount
        self.credits = credits
    }
}

public struct ClientHostResetCredit: Decodable, Equatable, Sendable {
    public let id: String
    public let status: String
    public let expiresAt: Double?

    public init(id: String, status: String, expiresAt: Double?) {
        self.id = id
        self.status = status
        self.expiresAt = expiresAt
    }
}

public struct ClientHostContextUsage: Decodable, Equatable, Sendable {
    /// Missing counters are unknown, while an explicitly reported zero is valid.
    public var displayValues: (used: Double, window: Double, percent: Double)? {
        guard let window = contextWindow, window.isFinite, window > 0 else { return nil }
        let used: Double
        if let tokens = usedTokens, tokens.isFinite, tokens >= 0 {
            used = min(tokens, window)
        } else if let remaining = remainingTokens, remaining.isFinite, remaining >= 0, remaining <= window {
            used = window - remaining
        } else { return nil }
        let percent = usedPercent.flatMap { $0.isFinite && $0 >= 0 && $0 <= 100 ? $0 : nil }
            ?? used / window * 100
        return (used, window, percent)
    }

    public let usedTokens: Double?
    public let contextWindow: Double?
    public let remainingTokens: Double?
    public let usedPercent: Double?

    public init(usedTokens: Double?, contextWindow: Double?, remainingTokens: Double?, usedPercent: Double?) {
        self.usedTokens = usedTokens
        self.contextWindow = contextWindow
        self.remainingTokens = remainingTokens
        self.usedPercent = usedPercent
    }
}

public struct ClientHostForecastSnapshot: Decodable, Equatable, Sendable {
    public let forecast: ClientHostResetForecast?
    public let checkedAt: String?
    public let sourceHealthy: Bool?
    public let sourceError: String?
    public let sourceUrl: String?

    public init(forecast: ClientHostResetForecast?, checkedAt: String?, sourceHealthy: Bool?,
                sourceError: String?, sourceUrl: String?) {
        self.forecast = forecast
        self.checkedAt = checkedAt
        self.sourceHealthy = sourceHealthy
        self.sourceError = sourceError
        self.sourceUrl = sourceUrl
    }
}

public struct ClientHostResetForecast: Decodable, Equatable, Sendable {
    public let postId: String
    public let text: String
    public let url: String?
    public let publishedAt: String
    public let estimateLabel: String
    public let expiresAt: String

    public init(postId: String, text: String, url: String?, publishedAt: String, estimateLabel: String,
                expiresAt: String) {
        self.postId = postId
        self.text = text
        self.url = url
        self.publishedAt = publishedAt
        self.estimateLabel = estimateLabel
        self.expiresAt = expiresAt
    }
}

public struct ClientHostUsageAPI: Sendable {
    private let baseURL: URL
    private let urlSession: URLSession
    private let reads = ClientSharedRead<UsageReadKey, ClientHostSessionUsage?>()

    public init(baseURL: URL, urlSession: URLSession = .shared) {
        self.baseURL = baseURL
        self.urlSession = urlSession
    }

    public func providerUsage(provider: String, model: String?) async throws -> ClientHostSessionUsage {
        let url = baseURL.appending(path: "provider-model-usage").appending(queryItems: [
            URLQueryItem(name: "provider", value: provider),
            URLQueryItem(name: "model", value: model)
        ])
        let (data, response) = try await urlSession.data(from: url)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        return try JSONDecoder().decode(ClientHostSessionUsage.self, from: data)
    }

    public func usage(sessionID: String, requireFreshAccount: Bool) async throws -> ClientHostSessionUsage? {
        let key = UsageReadKey(sessionID: sessionID, freshAccount: requireFreshAccount)
        return try await reads.value(for: key) { try await read(sessionID: sessionID, requireFreshAccount: requireFreshAccount) }
    }

    private func read(sessionID: String, requireFreshAccount: Bool) async throws -> ClientHostSessionUsage? {
        let url = baseURL.appending(path: "sessions/\(sessionID)/usage")
        let requestURL = requireFreshAccount
            ? url.appending(queryItems: [URLQueryItem(name: "freshAccount", value: "1")])
            : url
        var request = URLRequest(url: requestURL)
        if requireFreshAccount {
            request.cachePolicy = .reloadIgnoringLocalCacheData
        }
        let (data, response) = try await urlSession.data(for: request)
        guard let response = response as? HTTPURLResponse, response.statusCode == 200 else { return nil }
        return try JSONDecoder().decode(ClientHostSessionUsage.self, from: data)
    }

}

extension ClientSessionUsage {
    /// Project the paired device response into the same usage controls as the local host.
    public var hostSessionUsage: ClientHostSessionUsage? {
        func window(_ value: Window) -> ClientHostRateWindow {
            .init(usedPercent: value.usedPercent, windowDurationMins: value.windowDurationMins, resetsAt: value.resetsAt)
        }
        func limits(_ value: RateLimit) -> ClientHostRateLimit {
            .init(limitId: value.limitId, limitName: value.limitName,
                  primary: value.primary.map(window), secondary: value.secondary.map(window))
        }
        guard account != nil || context != nil || route != nil else { return nil }
        let matching = route == nil || (account?.provider == route?.providerId && account?.model == route?.modelId)
        let current = matching ? account : nil
        let reset = current?.rateLimitResetCredits.flatMap { details -> ClientHostResetCredits? in
            guard let count = details.availableCount else { return nil }
            return .init(availableCount: count, credits: details.credits?.compactMap { credit in
                guard let id = credit.id, let status = credit.status else { return nil }
                return .init(id: id, status: status, expiresAt: credit.expiresAt)
            })
        }
        let detail = context.map { ClientHostContextUsage(usedTokens: $0.usedTokens.map(Double.init),
            contextWindow: $0.contextWindow.map(Double.init), remainingTokens: $0.remainingTokens.map(Double.init),
            usedPercent: $0.usedPercent) }
        return .init(account: .init(available: current?.available, provider: current?.provider ?? route?.providerId,
            model: current?.model ?? route?.modelId, rateLimits: current?.rateLimits.map(limits),
            rateLimitsByLimitId: current?.rateLimitsByLimitId?.mapValues(limits), rateLimitResetCredits: reset),
            context: detail, accountFresh: matching ? accountFresh : false)
    }
}
