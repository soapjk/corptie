import SwiftUI
import CorptieClientCore

public enum ProviderQuotaColor {
    private static let light = [0xD93838, 0xD5630B, 0xB67F00, 0x719119, 0x09965F]
    private static let dark = [0xFF6567, 0xFF9947, 0xF5C94A, 0xB1DA58, 0x40D99A]
    private static let stops: [Double] = [20, 35, 50, 75, 100]

    public static func color(_ remaining: Double, scheme: ColorScheme) -> Color {
        let percent = min(100, max(20, remaining))
        let index = max(1, stops.firstIndex(where: { $0 >= percent }) ?? 4)
        let palette = scheme == .dark ? dark : light
        let ratio = (percent - stops[index - 1]) / (stops[index] - stops[index - 1])
        func channel(_ shift: Int) -> Double {
            let start = Double((palette[index - 1] >> shift) & 255)
            let end = Double((palette[index] >> shift) & 255)
            return (start + ratio * (end - start)) / 255
        }
        return Color(red: channel(16), green: channel(8), blue: channel(0))
    }
}

private struct QuotaDial: View {
    @Environment(\.conversationStrings) private var strings
    let window: ProviderQuotaWindow
    let now: Date
    let fresh: Bool
    let compact: Bool
    @Environment(\.colorScheme) private var scheme
    @State private var showingTime = false

    private var expired: Bool { window.resetsAt.map { $0 <= now } ?? false }
    private var size: CGFloat { compact ? 46 : 54 }
    private var timeLeft: Double? { fresh ? window.timeRemaining(at: now) : nil }

    private func label(_ value: Double) -> String {
        if value > 0 && value < 0.1 { return "<0.1%" }
        return SessionUsagePolicy.percent(value, maximumFractionDigits: value < 1 ? 1 : 0) + "%"
    }

    private var reset: String {
        guard let date = window.resetsAt else { return strings("重置时间未提供") }
        let minutes = max(1, Int(ceil(date.timeIntervalSince(now) / 60)))
        if minutes >= 1440 { return strings.format("%lld 天 %lld 小时后重置", minutes / 1440, minutes % 1440 / 60) }
        if minutes >= 60 { return strings.format("%lld 小时 %lld 分后重置", minutes / 60, minutes % 60) }
        return strings.format("%lld 分钟后重置", minutes)
    }

    private var details: String {
        var lines: [String] = []
        if let value = window.remaining {
            lines.append(strings.format(expired ? "上次剩余 %@" : "剩余 %@", label(value)))
        }
        if let timeLeft {
            lines.append(strings.format("本周期剩余时间 %@", label(timeLeft)))
            if let value = window.remaining {
                let diff = timeLeft - value
                let amount = abs(diff).formatted(.number.precision(.fractionLength(1)))
                lines.append(strings.format(diff >= 0 ? "用量超前 %@ 个百分点" : "用量落后 %@ 个百分点", amount))
            }
        }
        if let end = window.resetsAt { lines.append(end.formatted(date: .abbreviated, time: .shortened)) }
        return lines.joined(separator: "\n")
    }

    private func gauge(_ value: Double) -> some View {
        let color = ProviderQuotaColor.color(value, scheme: scheme)
        return ZStack {
            Circle().stroke(Color.secondary.opacity(0.14), lineWidth: 4)
            Circle().trim(from: 0, to: value / 100)
                .stroke(color, style: StrokeStyle(lineWidth: 4, lineCap: .round))
                .rotationEffect(.degrees(-90))
            if let timeLeft {
                Circle().fill(.secondary).frame(width: 4, height: 4)
                    .offset(y: -size / 2 - 5)
                    .rotationEffect(.degrees(timeLeft * 3.6))
            }
            Text(label(value)).font(.caption.weight(.semibold)).monospacedDigit()
                .lineLimit(1).minimumScaleFactor(0.72).padding(3)
                .foregroundStyle(value == 0 ? color : Color.primary)
        }
        .frame(width: size, height: size)
        .padding(5)
    }

    var body: some View {
        let title = window.localizedTitle(strings.callAsFunction)
        let detail = details
        let state = expired ? strings("待更新") : reset
        Button { showingTime.toggle() } label: {
            HStack(spacing: 9) {
                if !expired, let value = window.remaining { gauge(value) }
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.callout.weight(.medium))
                    if !expired {
                        if window.remaining == nil {
                            Text(window.localizedPoints(strings.callAsFunction) ?? strings("暂无读数"))
                        } else if window.remaining == 0 {
                            Text("已用完", bundle: .module).foregroundStyle(.red)
                        }
                    }
                    Text(state)
                    if !expired, !compact, let date = window.resetsAt {
                        Text(date.formatted(date: .abbreviated, time: .shortened))
                    }
                }
                .font(.caption).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .help(detail)
        .accessibilityLabel([title, detail, state].joined(separator: " "))
        .popover(isPresented: $showingTime) {
            Text(detail.isEmpty ? strings("暂未提供额度明细") : detail)
                .font(.callout).padding(12).presentationCompactAdaptation(.popover)
        }
    }
}

struct ProviderQuotaList<Brand: View>: View {
    @Environment(\.conversationStrings) private var strings
    let model: ProviderSettingsState
    let brand: (String, String) -> Brand
    let now: Date
    let wide: Bool

    @ViewBuilder var body: some View {
        ForEach(model.groups) { group in
            if model.filter == nil || model.filter == group.id {
                HStack(spacing: 7) {
                    brand(group.id, group.source.name)
                    if group.rows.count > 1 {
                        Text(strings.format("%lld 个账号", group.rows.count)).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button(strings("配置")) { model.show(.engines, provider: group.id) }
                        .buttonStyle(.corptieAction).disabled(model.saving)
                        .accessibilityLabel(strings.format("配置 %@", group.source.name))
                }.padding(.top, 12)
                if group.rows.isEmpty {
                    HStack {
                        Text(reason(group.source.state)).foregroundStyle(.secondary)
                        if group.source.state == "failed" {
                            Button(strings("重试")) { model.reload(refresh: true) }.buttonStyle(.corptieInline)
                        }
                    }.padding(.vertical, 8)
                }
                ForEach(group.rows) { row in
                    let fresh = row.account.state == "ready" && !model.offline
                    let hasPair = row.windows.count == 2 && row.windows[0].group == row.windows[1].group
                    Group {
                        if wide {
                            HStack(alignment: .center, spacing: 14) {
                                identity(row, group: group, fresh: fresh).frame(width: 175, alignment: .leading)
                                windows(row, fresh: fresh, pair: hasPair)
                            }
                        } else {
                            VStack(alignment: .leading, spacing: 8) {
                                identity(row, group: group, fresh: fresh)
                                windows(row, fresh: fresh, pair: hasPair)
                            }
                        }
                    }.padding(.vertical, 10)
                    Divider()
                }
            }
        }
        if model.groups.isEmpty && !model.loading && !model.offline {
            Text("这台设备还没有已启用的 Provider", bundle: .module).foregroundStyle(.secondary).padding(.vertical)
        }
    }

    private func usageNotice(_ windows: [ProviderQuotaWindow]) -> String? {
        var low: String?
        var ahead: String?
        for window in windows {
            guard let value = window.remaining,
                  let notice = window.notice(at: now, localize: strings.callAsFunction) else { continue }
            if value == 0 { return notice }
            if value < 30 { low = low ?? notice }
            else { ahead = ahead ?? notice }
        }
        return low ?? ahead
    }

    private func identity(_ row: ProviderQuotaRow, group: ProviderQuotaGroup, fresh: Bool) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 5) {
                Text(verbatim: row.account.name).font(.callout.weight(.medium)).lineLimit(2)
                if let plan = row.account.plan { Text(plan.capitalized).font(.caption).foregroundStyle(.secondary) }
                if row.account.current && group.rows.count > 1 {
                    Text("当前", bundle: .module).font(.caption2.weight(.medium)).padding(.horizontal, 4).padding(.vertical, 2)
                        .background(.quaternary, in: RoundedRectangle(cornerRadius: 4))
                }
            }
            if let start = row.account.period?.start, let end = row.account.period?.end {
                Text(strings.format("账期 %@ – %@", Date(timeIntervalSince1970: start).formatted(date: .abbreviated, time: .omitted),
                                    Date(timeIntervalSince1970: end).formatted(date: .abbreviated, time: .omitted)))
            }
            if !fresh {
                HStack {
                    Text(model.offline ? strings("上次记录") : reason(row.account.state))
                    if row.account.state == "failed" {
                        Button(strings("重试")) { model.reload(refresh: true, account: (group.id, row.id)) }
                            .buttonStyle(.corptieInline).disabled(model.loading)
                    }
                }
            } else if let notice = usageNotice(row.windows) {
                Text(notice).foregroundStyle(.primary)
            }
            if let date = row.account.observedDate {
                Text(strings.format("更新于 %@", date.formatted(date: .abbreviated, time: .shortened)))
            }
            if let credits = row.account.usage?.rateLimitResetCredits {
                Text(strings.format("可重置 %lld 次", credits.availableCount))
                if let expiry = credits.availableExpirationDates(now: now).first {
                    Text(strings.format("最早到期 %@", expiry.formatted(date: .abbreviated, time: .shortened)))
                }
            }
        }.font(.caption).foregroundStyle(.secondary)
    }

    @ViewBuilder private func windows(_ row: ProviderQuotaRow, fresh: Bool, pair: Bool) -> some View {
        if row.windows.isEmpty {
            if fresh { Text("暂无额度数据", bundle: .module).foregroundStyle(.secondary) }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                if pair || row.windows.count == 1 {
                    if let name = row.windows.first?.group { Text(name).font(.caption).foregroundStyle(.secondary) }
                    let columns = [GridItem(.adaptive(minimum: wide ? 182 : 142), spacing: 10, alignment: .leading)]
                    LazyVGrid(columns: columns, alignment: .leading, spacing: 8) {
                        ForEach(row.windows) { window in
                            QuotaDial(window: window, now: now, fresh: fresh, compact: !wide)
                        }
                        if wide, row.windows.count == 1, row.windows.first?.isWeekly == true,
                           model.showsShortWindow {
                            Text("5 小时 · 不适用", bundle: .module).font(.caption).foregroundStyle(.secondary)
                        }
                    }
                } else {
                    ForEach(row.windows) { window in
                        HStack {
                            if let name = window.group { Text(name).font(.caption).foregroundStyle(.secondary) }
                            QuotaDial(window: window, now: now, fresh: fresh, compact: !wide)
                        }
                    }
                }
            }
        }
    }

    private func reason(_ state: String) -> String {
        let key = switch state {
        case "currentOnly": "仅当前账号可查询"
        case "unsupported": "暂不支持查询额度"
        case "loginRequired": "需要重新登录"
        case "noAccounts": "尚未添加账号"
        case "stale": "记录已过期"
        case "failed": "刷新失败"
        case "pending": model.loading ? "正在获取" : "待更新"
        default: "暂无额度数据"
        }
        return strings(key)
    }
}
