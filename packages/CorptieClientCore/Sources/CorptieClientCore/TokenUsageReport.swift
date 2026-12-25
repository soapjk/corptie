import Foundation

public enum TokenUsagePeriod: Int, CaseIterable, Sendable {
    case today = 1, week = 7, month = 30
}

public struct TokenUsageReport: Decodable, Sendable {
    public enum Status: String, Decodable, Sendable { case ready, rangeTooLarge }

    public let schemaVersion: Int
    public let serverId: String
    public let days: Int
    public let asOfMs: Int
    public let sinceMs: Int
    public let timeZone: String
    public let status: Status
    public let buckets: [Bucket]

    public struct Bucket: Decodable, Sendable {
        public let startMs: Int
        public let label: String
        public let engines: [Reading]
    }

    public struct Reading: Decodable, Sendable {
        public let providerId: String
        public let turns: Int
        public let measured: Int
        public let total: Int?
        public let input: Int?
        public let output: Int?
        public let cacheRead: Int?
        public let cacheWrite: Int?
        public let thought: Int?
    }

    public struct Summary: Sendable {
        public let turns: Int
        public let measured: Int
        public let total: Int?
        public let input: Int?
        public let output: Int?
        public let cacheRead: Int?
        public let cacheWrite: Int?
        public let thought: Int?

        public init(_ rows: [Reading]) {
            turns = rows.reduce(0) { $0 + $1.turns }
            measured = rows.reduce(0) { $0 + $1.measured }
            // A provider with only missing readings affects coverage, not the
            // breakdown of the measured tokens. Never fill absent fields with 0.
            let reported = rows.filter { $0.measured > 0 }
            func sum(_ key: KeyPath<Reading, Int?>) -> Int? {
                guard !reported.isEmpty else { return nil }
                var result = 0
                for row in reported {
                    guard let value = row[keyPath: key] else { return nil }
                    result += value
                }
                return result
            }
            total = sum(\.total)
            input = sum(\.input)
            output = sum(\.output)
            cacheRead = sum(\.cacheRead)
            cacheWrite = sum(\.cacheWrite)
            thought = sum(\.thought)
        }
    }

    func validate(period: TokenUsagePeriod) throws {
        guard schemaVersion == 1, days == period.rawValue,
              TimeZone(identifier: timeZone) != nil,
              status == .ready ? (1...(days == 1 ? 25 : days)).contains(buckets.count) : buckets.isEmpty
        else { throw ClientConnectionError.invalidResponse }
        var count = 0
        var total = 0
        for bucket in buckets {
            for row in bucket.engines {
                guard row.turns > 0, row.turns <= Int.max - count, (0...row.turns).contains(row.measured),
                      (row.measured == 0) == (row.total == nil),
                      (0...(Int.max - total)).contains(row.total ?? 0),
                      [row.input, row.output, row.cacheRead, row.cacheWrite, row.thought]
                        .allSatisfy({ (0...(row.total ?? 0)).contains($0 ?? 0) })
                else { throw ClientConnectionError.invalidResponse }
                count += row.turns
                total += row.total ?? 0
            }
        }
    }
}

extension ProviderSettingsHost {
    @MainActor public func tokenUsage(_ period: TokenUsagePeriod) async throws -> TokenUsageReport {
        let api = ClientProviderSettingsAPI(transport: try await connect(), expectedHost: expectedServer)
        try Task.checkCancellation()
        return try await api.readTokenUsage(period)
    }
}
