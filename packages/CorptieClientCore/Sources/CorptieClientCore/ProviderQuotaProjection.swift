import Foundation

public struct ProviderQuotaWindow: Equatable, Identifiable, Sendable {
    public let id: String
    public let group: String?
    private let windowMinutes: Int?
    public var title: String { localizedTitle { $0 } }
    public let remaining: Double?
    public let duration: TimeInterval?
    public let resetsAt: Date?
    public let isWeekly: Bool
    private let remainingPoints: Double?
    public var points: String? { localizedPoints { $0 } }

    public func localizedTitle(_ localize: (String) -> String) -> String {
        if remainingPoints != nil { return localize("本期套餐") }
        if isWeekly { return localize("周限额") }
        guard let minutes = windowMinutes else { return localize("额度") }
        if minutes % 1440 == 0 { return String(format: localize("%lld 天"), minutes / 1440) }
        if minutes % 60 == 0 { return String(format: localize("%lld 小时"), minutes / 60) }
        return String(format: localize("%lld 分钟"), minutes)
    }

    public func localizedPoints(_ localize: (String) -> String) -> String? {
        remainingPoints.map { String(format: localize("%@ 点"), $0.formatted()) }
    }

    public func timeRemaining(at now: Date) -> Double? {
        guard let duration, duration > 0, let resetsAt, resetsAt > now else { return nil }
        return min(100, 100 * resetsAt.timeIntervalSince(now) / duration)
    }

    public func notice(at now: Date, localize: (String) -> String = { $0 }) -> String? {
        guard let remaining, resetsAt.map({ $0 > now }) ?? true else { return nil }
        if remaining == 0 { return String(format: localize("%@已用完"), localizedTitle(localize)) }
        if remaining < 30 { return String(format: localize("%@偏低"), localizedTitle(localize)) }
        guard let time = timeRemaining(at: now), time - remaining >= 10 else { return nil }
        return String(format: localize("%@用量超前 %lld 个百分点"), localizedTitle(localize), Int((time - remaining).rounded()))
    }

    public static func windows(_ account: ProviderQuotaOverview.Account) -> [Self] {
        var windows: [Self] = []
        let usage = account.usage
        let buckets = usage?.rateLimitsByLimitId ?? [:]
        var ids = Set<String>()
        var limits: [(String, ClientHostRateLimit)] = []
        for (key, limit) in buckets.sorted(by: { $0.key < $1.key }) {
            let id = limit.limitId ?? key
            if ids.insert(id).inserted { limits.append((id, limit)) }
        }
        if let main = usage?.rateLimits, !limits.contains(where: {
            ($0.0 == main.limitId || (main.limitId == nil && $0.1.primary == main.primary && $0.1.secondary == main.secondary))
        }) {
            limits.insert((main.limitId ?? "default", main), at: 0)
        }
        for (id, limit) in limits {
            var group: [Self] = []
            for (index, window) in [limit.primary, limit.secondary].enumerated() {
                guard let window else { continue }
                let minutes = window.windowDurationMins.flatMap { $0 > 0 ? $0 : nil }
                let weekly = minutes == 10_080
                let percent = window.usedPercent.flatMap { $0.isFinite && (0...100).contains($0) ? 100 - $0 : nil }
                let end = window.resetsAt.flatMap { $0.isFinite && $0 > 0 ? Date(timeIntervalSince1970: $0) : nil }
                let item = Self(id: "\(id)/\(index)", group: limits.count > 1 ? limit.limitName ?? id : limit.limitName,
                                windowMinutes: minutes, remaining: percent, duration: minutes.map { Double($0) * 60 },
                                resetsAt: end, isWeekly: weekly, remainingPoints: nil)
                if !group.contains(where: { $0.duration == item.duration && $0.resetsAt == item.resetsAt && $0.remaining == item.remaining }) {
                    group.append(item)
                }
            }
            if group.last?.isWeekly == true { group.reverse() }
            windows.append(contentsOf: group)
        }
        if let period = account.period, let remaining = period.remaining, remaining >= 0 {
            let total = period.total
            let percent = total.flatMap { $0 > 0 && $0 >= remaining ? 100 * remaining / $0 : nil }
            let duration = period.start.flatMap { start in period.end.map { $0 - start } }
            windows.append(.init(id: "subscription", group: nil, windowMinutes: nil, remaining: percent,
                                 duration: duration, resetsAt: period.end.map(Date.init(timeIntervalSince1970:)),
                                 isWeekly: false, remainingPoints: remaining))
        }
        return windows
    }
}

public struct ProviderQuotaRow: Identifiable, Sendable {
    public let account: ProviderQuotaOverview.Account
    public let windows: [ProviderQuotaWindow]
    public var id: String { account.id }
}

public struct ProviderQuotaGroup: Identifiable, Sendable {
    public let source: ProviderQuotaOverview.Group
    public let rows: [ProviderQuotaRow]
    public let hasShortWindow: Bool
    public var id: String { source.id }

    public static func project(_ groups: [ProviderQuotaOverview.Group]) -> [Self] {
        groups.map { group in
            let rows = group.accounts.map { ProviderQuotaRow(account: $0, windows: ProviderQuotaWindow.windows($0)) }
            return Self(source: group, rows: rows,
                        hasShortWindow: rows.contains { $0.windows.contains { $0.duration == 18_000 } })
        }
    }
}
