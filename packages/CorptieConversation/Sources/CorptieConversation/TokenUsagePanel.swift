import Charts
import CorptieClientCore
import SwiftUI

public struct TokenUsagePanel: View {
    @Environment(\.conversationStrings) private var strings
    private let hosts: [ProviderSettingsHost]
    private let active: Bool
    private let connectionID: UUID?
    @State private var selectedID: String?
    @State private var period = TokenUsagePeriod.week
    @State private var refresh = 0
    @State private var loading = false

    public init(hosts: [ProviderSettingsHost], active: Bool, connectionID: UUID? = nil) {
        self.hosts = hosts
        self.active = active
        self.connectionID = connectionID
    }

    private struct Request: Hashable {
        let device: String
        let access: UUID?
        let connection: UUID?
        let period: TokenUsagePeriod
        let refresh: Int
    }

    private var host: ProviderSettingsHost? {
        guard let selectedID else { return hosts.first }
        return hosts.first { $0.id == selectedID }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(strings("用量统计")).font(.headline)
                Spacer()
                ProviderSettingsHostPicker(hosts: hosts, host: host) { selectedID = $0.id }
            }
            ViewThatFits(in: .horizontal) {
                HStack { periods.fixedSize(); Spacer(); refreshButton }
                VStack(alignment: .leading) { periods; refreshButton }
            }
            Divider()
            if active, let host {
                TokenUsageContent(host: host, period: period, loading: $loading)
                    .id(Request(device: host.id, access: host.principalID, connection: connectionID,
                                 period: period, refresh: refresh))
            } else {
                Text(strings("设备未连接，连接恢复后将自动更新")).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .onChange(of: hosts.first?.id, initial: true) { _, first in
            if selectedID == nil { selectedID = first }
        }
    }

    private var periods: some View {
        Picker(strings("统计范围"), selection: $period) {
            Text(strings("今天")).tag(TokenUsagePeriod.today)
            Text(strings("近 7 天")).tag(TokenUsagePeriod.week)
            Text(strings("近 30 天")).tag(TokenUsagePeriod.month)
        }.labelsHidden().pickerStyle(.segmented)
    }

    private var refreshButton: some View {
        Button { refresh += 1 } label: { Label(strings("刷新"), systemImage: "arrow.clockwise") }
            .buttonStyle(.corptieAction).disabled(!active || host == nil || loading)
    }
}

// A new view identity owns each request. An old transport can finish after a
// device switch, but it cannot install results in the replacement view.
private struct TokenUsageContent: View {
    @Environment(\.conversationStrings) private var strings
    let host: ProviderSettingsHost
    let period: TokenUsagePeriod
    @Binding var loading: Bool
    @State private var report: TokenUsageReport?
    @State private var failure: String?

    var body: some View {
        Group {
            if let report {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        Text(strings("更新于") + " " + date(report.asOfMs) + " · " + report.timeZone)
                            .font(.caption).foregroundStyle(.secondary)
                        if report.status == .rangeTooLarge {
                            Text(strings(period == .today ? "今天的轮次过多，无法完整统计" : "轮次过多，请缩短统计范围"))
                        } else if report.buckets.allSatisfy({ $0.engines.isEmpty }) {
                            Text(strings("此时段没有记录到已结束的轮次"))
                        } else {
                            TokenUsageBreakdown(report: report)
                        }
                        Divider()
                        Text(strings("开始记录") + " " + date(report.sinceMs) + " · " + strings("仅含当前可见的保留记录"))
                            .font(.caption).foregroundStyle(.secondary)
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 12)
                }
            } else if let failure {
                Text(strings(failure)).foregroundStyle(.secondary)
            } else {
                ProgressView().controlSize(.small).accessibilityLabel(strings("正在加载用量"))
            }
        }
        .task {
            loading = true
            defer { if !Task.isCancelled { loading = false } }
            do {
                let result = try await host.tokenUsage(period)
                try Task.checkCancellation()
                report = result
            } catch {
                guard !Task.isCancelled else { return }
                if let service = error as? ClientServiceFailure, [401, 403].contains(service.statusCode) {
                    failure = "没有权限读取此设备的用量"
                } else if let error = error as? ClientConnectionError, case .outsideEndpoint = error {
                    failure = "设备身份已改变，请重新连接"
                } else {
                    failure = "无法读取用量，请检查设备连接后刷新"
                }
            }
        }
    }

    private func date(_ ms: Int) -> String {
        var style = Date.FormatStyle(date: .numeric, time: .shortened)
        if let identifier = report?.timeZone, let zone = TimeZone(identifier: identifier) { style.timeZone = zone }
        return Date(timeIntervalSince1970: Double(ms) / 1000).formatted(style)
    }
}

private struct TokenUsageBreakdown: View {
    typealias Summary = TokenUsageReport.Summary
    @Environment(\.conversationStrings) private var strings
    @State private var selected: Int?
    @State private var table = false
    @State private var expanded = false
    let report: TokenUsageReport
    let totals: [Summary]

    init(report: TokenUsageReport) {
        self.report = report
        totals = report.buckets.map { Summary($0.engines) }
    }

    private func value(_ count: Int?) -> String { count?.formatted() ?? "—" }

    var body: some View {
        let slot = selected.flatMap { totals.indices.contains($0) ? $0 : nil }
        let rows = slot.map { report.buckets[$0].engines } ?? report.buckets.flatMap(\.engines)
        let summary = Summary(rows)
        let byEngine = Dictionary(grouping: rows, by: \.providerId).mapValues(Summary.init)
        let hasTrend = totals.contains { $0.total != nil }
        HStack {
            Text(slot.map { report.buckets[$0].label } ?? strings("所选时段")).font(.subheadline)
            if slot != nil {
                Button(strings("全部时段")) { selected = nil }.buttonStyle(.corptieInline)
            }
            Spacer()
            if hasTrend {
                Picker(strings("展示方式"), selection: $table) {
                    Text(strings("趋势")).tag(false)
                    Text(strings("明细")).tag(true)
                }.labelsHidden().pickerStyle(.segmented).fixedSize()
            }
        }
        Text(value(summary.total) + " Token").font(.title.weight(.medium)).monospacedDigit()
        Text(coverage(summary)).font(.callout).foregroundStyle(.secondary)
        if summary.measured > 0 && summary.measured < summary.turns {
            Text(strings("部分轮次未提供用量")).font(.caption).foregroundStyle(.secondary)
        }
        if summary.measured > 0 {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 122), alignment: .leading)], alignment: .leading, spacing: 10) {
                metric("输入（含缓存）", summary.input)
                metric("输出（含推理）", summary.output)
                if expanded {
                    if let read = summary.cacheRead { metric("缓存读取", read) }
                    if let write = summary.cacheWrite { metric("缓存写入", write) }
                    if let thought = summary.thought { metric("推理", thought) }
                }
            }
            if summary.cacheRead != nil || summary.cacheWrite != nil || summary.thought != nil {
                Button { expanded.toggle() } label: {
                    Label(strings("缓存与推理"), systemImage: expanded ? "chevron.up" : "chevron.down")
                }.buttonStyle(.corptieInline)
            }
        }
        if table || !hasTrend { details } else { chart }
        Text(strings("仅统计引擎回报的逐轮用量，未回报的部分不计入总数。缓存和推理已包含在输入和输出中。"))
            .font(.caption).foregroundStyle(.secondary)
        if !byEngine.isEmpty {
            Divider()
            Text(strings("执行引擎")).font(.headline)
            ForEach(byEngine.sorted { ($0.value.total ?? -1, $0.key) > ($1.value.total ?? -1, $1.key) }, id: \.key) { provider, engine in
                HStack {
                    Text(providerName(provider))
                    Spacer()
                    VStack(alignment: .trailing) {
                        HStack {
                            if let total = summary.total, total > 0, let part = engine.total {
                                Text((Double(part) / Double(total)).formatted(.percent.precision(.fractionLength(0...1))))
                                    .foregroundStyle(.secondary)
                            }
                            Text(value(engine.total))
                        }.monospacedDigit()
                        Text(coverage(engine)).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    private func coverage(_ summary: Summary) -> String {
        if summary.turns == 0 { return strings("无记录") }
        if summary.measured == 0 { return strings("未回报逐轮用量") + " · " + strings.format("%lld 轮", summary.turns) }
        return strings.format("已统计 %lld / %lld 轮", summary.measured, summary.turns)
    }

    private func metric(_ label: String, _ count: Int?) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(strings(label)).font(.caption).foregroundStyle(.secondary)
            Text(value(count)).monospacedDigit()
        }
    }

    private var chart: some View {
        Chart {
            ForEach(totals.indices, id: \.self) { index in
                if let count = totals[index].total {
                    BarMark(x: .value("Slot", index), y: .value("Token", count))
                        .foregroundStyle(Color.primary.opacity(selected == nil || selected == index ? 0.78 : 0.28))
                        .accessibilityLabel(report.buckets[index].label)
                        .accessibilityValue(value(count))
                }
            }
            if let selected {
                RuleMark(x: .value("Slot", selected)).foregroundStyle(.secondary)
            }
        }
        .chartXScale(domain: -0.5...(Double(totals.count) - 0.5))
        .chartXAxis {
            AxisMarks(values: Array(stride(from: 0, to: totals.count, by: max(1, (totals.count + 4) / 5)))) { tick in
                if let index = tick.as(Int.self), totals.indices.contains(index) {
                    AxisValueLabel { Text(report.buckets[index].label) }
                }
            }
        }
        .chartGesture { proxy in
            SpatialTapGesture().onEnded { tap in
                guard let slot: Int = proxy.value(atX: tap.location.x), totals.indices.contains(slot) else { return }
                selected = selected == slot ? nil : slot
            }
        }
        .frame(height: 170)
    }

    private var details: some View {
        ForEach(totals.indices, id: \.self) { index in
            Button { selected = selected == index ? nil : index } label: {
                HStack {
                    Text(report.buckets[index].label)
                    if selected == index { Image(systemName: "checkmark") }
                    Spacer()
                    Text(coverage(totals[index])).font(.caption).foregroundStyle(.secondary)
                    Text(value(totals[index].total))
                }.monospacedDigit().frame(minHeight: 32).contentShape(Rectangle())
            }.buttonStyle(.corptieContainer)
        }
    }

    private func providerName(_ id: String) -> String {
        switch id {
        case "codex-app-server": "Codex"
        case "claude-sdk": "Claude Code"
        case "antigravity": "Antigravity"
        case "openclacky": "OpenClacky"
        default: id
        }
    }
}
