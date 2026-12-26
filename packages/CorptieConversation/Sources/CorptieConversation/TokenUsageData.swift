import CorptieClientCore
import Foundation

extension TokenUsagePeriod {
    var title: String {
        switch self {
        case .today: "今天"
        case .week: "近 7 天"
        case .month: "近 30 天"
        }
    }
}

extension TokenUsageReport {
    func localDate(_ milliseconds: Int, locale: Locale, timeOnly: Bool = false) -> String {
        var style = Date.FormatStyle(date: timeOnly ? .omitted : .numeric, time: .shortened, locale: locale)
        if let zone = TimeZone(identifier: timeZone) { style.timeZone = zone }
        return Date(timeIntervalSince1970: Double(milliseconds) / 1000).formatted(style)
    }
}

struct TokenUsageRequest: Hashable {
    let device: String
    let principal: UUID?
    let connection: UUID?
    let period: TokenUsagePeriod
    let revision: Int

    init(host: ProviderSettingsHost, connectionID: UUID?, period: TokenUsagePeriod, revision: Int) {
        device = host.id
        principal = host.principalID
        connection = connectionID
        self.period = period
        self.revision = revision
    }
}

struct TokenUsageResult {
    enum Content {
        case loaded(TokenUsageData)
        case failed(String)
    }

    let request: TokenUsageRequest
    let content: Content

    @MainActor static func load(_ request: TokenUsageRequest, host: ProviderSettingsHost) async -> Self {
        do {
            let report = try await host.tokenUsage(request.period)
            try Task.checkCancellation()
            return Self(request: request, content: .loaded(TokenUsageData(report)))
        } catch {
            let reason: String
            if let service = error as? ClientServiceFailure, [401, 403].contains(service.statusCode) {
                reason = "没有权限读取此设备的用量"
            } else if let connection = error as? ClientConnectionError, case .outsideEndpoint = connection {
                reason = "设备身份已改变，请重新连接"
            } else {
                reason = "无法读取用量，请检查设备连接后刷新"
            }
            return Self(request: request, content: .failed(reason))
        }
    }
}

enum UsageMetric: CaseIterable {
    case total, input, output

    var title: String {
        switch self {
        case .total: "已记录总量"
        case .input: "输入"
        case .output: "输出"
        }
    }

    var icon: String {
        switch self {
        case .total: "square.3.layers.3d"
        case .input: "arrow.down.left"
        case .output: "arrow.up.right"
        }
    }

    func value(_ summary: TokenUsageReport.Summary) -> Int? {
        switch self {
        case .total: summary.total
        case .input: summary.input
        case .output: summary.output
        }
    }

    func components(_ summary: TokenUsageReport.Summary) -> [(String, Int)] {
        var parts: [(String, Int)] = []
        switch self {
        case .input:
            if let read = summary.cacheRead { parts.append(("缓存读取", read)) }
            if let write = summary.cacheWrite { parts.append(("缓存写入", write)) }
            if let input = summary.input, let read = summary.cacheRead, let write = summary.cacheWrite,
               read <= input, write <= input - read {
                parts.append(("其余输入", input - read - write))
            }
        case .output:
            if let thought = summary.thought {
                parts.append(("推理", thought))
                if let output = summary.output, thought <= output { parts.append(("其余输出", output - thought)) }
            }
        case .total: break
        }
        return parts
    }
}

// The service supplies bounded time buckets grouped by provider. Keep one
// projection per response so selecting a slot never re-reads or regroups turns.
struct TokenUsageData {
    struct Slice {
        let summary: TokenUsageReport.Summary
        let engines: [(id: String, summary: TokenUsageReport.Summary)]

        init(_ rows: [TokenUsageReport.Reading]) {
            summary = .init(rows)
            guard let first = rows.first else { engines = []; return }
            if rows.allSatisfy({ $0.providerId == first.providerId }) {
                engines = [(first.providerId, summary)]
                return
            }
            engines = Dictionary(grouping: rows, by: \.providerId).map { (id: $0.key, summary: TokenUsageReport.Summary($0.value)) }.sorted {
                ($0.summary.total ?? -1, $0.id) > ($1.summary.total ?? -1, $1.id)
            }
        }

        var average: Int? {
            guard let total = summary.total, summary.measured > 0 else { return nil }
            let parts = total.quotientAndRemainder(dividingBy: summary.measured)
            return parts.quotient + (parts.remainder >= summary.measured - parts.remainder ? 1 : 0)
        }
    }

    let report: TokenUsageReport
    let range: Slice
    let slots: [Slice]

    init(_ report: TokenUsageReport) {
        self.report = report
        slots = report.buckets.map { Slice($0.engines) }
        range = Slice(report.buckets.flatMap(\.engines))
    }

    func trend(_ metric: UsageMetric) -> (peak: Int?, step: Double) {
        var peak: Int?
        var maximum = 0
        for index in slots.indices {
            if let value = metric.value(slots[index].summary), value > maximum {
                maximum = value
                peak = index
            }
        }
        let target = max(1, Double(maximum) / 4)
        let base = pow(10.0, floor(log10(target)))
        let step = [1.0, 2, 5, 10].first { $0 * base >= target } ?? 10
        return (peak, step * base)
    }
}
