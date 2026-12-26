import CorptieClientCore
import SwiftUI

struct TokenUsagePanel<Brand: View>: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.locale) private var locale
    let result: TokenUsageResult
    let compact: Bool
    let brand: (String, String) -> Brand

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                switch result.content {
                case .failed(let reason):
                    Text(strings(reason)).foregroundStyle(.secondary)
                case .loaded(let data):
                    let report = data.report
                    if report.status == .rangeTooLarge {
                        Text(strings(report.days == 1 ? "今天的轮次过多，无法完整统计" : "轮次过多，请缩短统计范围"))
                    } else if data.range.summary.turns == 0 {
                        Text(strings("此时段没有记录到已结束的轮次")).foregroundStyle(.secondary)
                    } else {
                        TokenUsageBreakdown(data: data, compact: compact, brand: brand)
                    }
                    let layout = compact ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
                                         : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
                    layout {
                        Label(strings("仅统计可见的已结束轮次，未回报的轮次不计入用量和均值。"), systemImage: "info.circle")
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Text(strings("开始记录") + " " + report.localDate(report.sinceMs, locale: locale))
                    }.font(.caption).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.bottom, 12)
        }
    }
}

private struct TokenUsageBreakdown<Brand: View>: View {
    typealias Summary = TokenUsageReport.Summary
    @Environment(\.conversationStrings) private var strings
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var metric = UsageMetric.total
    @State private var expanded: UsageMetric?
    @State private var selected: Int?
    @State private var table = false
    let data: TokenUsageData
    let compact: Bool
    let brand: (String, String) -> Brand

    private var slice: TokenUsageData.Slice { selected.map { data.slots[$0] } ?? data.range }
    private var inset: CGFloat { compact ? 13 : 24 }
    private var surface: Color { Color.primary.opacity(0.025) }

    var body: some View {
        VStack(spacing: 0) {
            overview
            if let expanded {
                HStack(spacing: 16) {
                    ForEach(expanded.components(slice.summary), id: \.0) { name, count in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(strings(name)).font(.caption).foregroundStyle(.secondary)
                            Text(value(count)).font(.callout.weight(.medium)).minimumScaleFactor(0.7)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, inset).padding(.vertical, 12).background(surface)
                Divider()
            }
            VStack(alignment: .leading, spacing: 16) {
                chartHeader
                if table {
                    details
                } else {
                    TokenUsageTrend(data: data, metric: metric, compact: compact, selected: selected,
                                    select: select)
                }
            }.padding(inset)
            if !slice.engines.isEmpty {
                Divider()
                engineList
            }
        }
        .monospacedDigit()
        .clipShape(RoundedRectangle(cornerRadius: 13))
        .overlay {
            RoundedRectangle(cornerRadius: 13).strokeBorder(Color.primary.opacity(0.13))
                .allowsHitTesting(false)
        }
    }

    private var overview: some View {
        let row = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 0)) : AnyLayout(HStackLayout(spacing: 0))
        return VStack(spacing: 0) {
            if compact { tile(.total) }
            row {
                if !compact {
                    tile(.total)
                    Divider()
                }
                tile(.input)
                Divider()
                tile(.output)
            }
        }.fixedSize(horizontal: false, vertical: true)
    }

    private func tile(_ item: UsageMetric) -> some View {
        let total = item == .total
        let summary = slice.summary
        let count = item.value(summary)
        let active = metric == item
        let size: CGFloat = total ? (compact ? 30 : 37) : (compact ? 21 : 30)
        return VStack(alignment: .leading, spacing: compact ? 6 : 10) {
            Button {
                metric = item
                expanded = nil
            } label: {
                VStack(alignment: .leading, spacing: compact ? 5 : 9) {
                    HStack(spacing: 6) {
                        Image(systemName: item.icon)
                        Text(strings(item.title)).fontWeight(.medium)
                        if !total {
                            Text(strings(item == .input ? "含缓存" : "含推理"))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .font(.callout)
                    .foregroundStyle(active ? Color.primary : .secondary)
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Text(value(count)).font(.system(size: size, weight: .semibold))
                        if total && count != nil { Text(verbatim: "Token").font(.body).foregroundStyle(.secondary) }
                    }
                    .lineLimit(1).minimumScaleFactor(0.52)
                    .frame(minHeight: compact ? size + 4 : 44, alignment: .leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityAddTraits(active ? .isSelected : [])

            let narrow = compact && !total
            let layout = narrow ? AnyLayout(VStackLayout(alignment: .leading, spacing: 3))
                                : AnyLayout(HStackLayout(spacing: 8))
            layout {
                if total {
                    Text(coverage(summary))
                    if summary.measured < summary.turns {
                        let missing = summary.turns - summary.measured
                        HStack(spacing: 4) {
                            Circle().fill(.orange).frame(width: 6, height: 6)
                            Text(strings.format("%lld 轮未回报", missing))
                        }
                        .padding(.vertical, 3).padding(.horizontal, 6)
                        .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 5))
                    }
                } else {
                    if let count, let sum = summary.total, sum > 0 {
                        Text(strings.format("占总量 %@", percent(count, sum, digits: 2)))
                    } else if count == nil {
                        Text(strings(summary.measured == 0 ? (summary.turns == 0 ? "无记录" : "未回报") : "分项不全"))
                    }
                    if !item.components(summary).isEmpty {
                        if !narrow { Divider().frame(height: 12) }
                        Button {
                            metric = item
                            expanded = expanded == item ? nil : item
                            table = false
                        } label: {
                            HStack(spacing: 4) {
                                Text(strings(item == .input ? "缓存明细" : "推理明细"))
                                Image(systemName: expanded == item ? "chevron.up" : "chevron.down")
                            }.foregroundStyle(.primary).frame(minHeight: compact ? 30 : 22)
                        }
                        .buttonStyle(.corptieInline)
                        .accessibilityAddTraits(expanded == item ? .isSelected : [])
                    }
                }
            }
            .font(.caption).foregroundStyle(.secondary)
            .lineLimit(1).minimumScaleFactor(0.75)
            .frame(minHeight: narrow ? 51 : 22, alignment: .topLeading)
        }
        .padding(.horizontal, inset).padding(.vertical, compact ? 13 : 23)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(active ? Color.clear : surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(Color.primary.opacity(active ? 0.9 : 0.1)).frame(height: active ? 2 : 1)
        }
    }

    private var chartHeader: some View {
        let interval = data.report.days == 1 ? "每小时%@" : "每日%@"
        let layout = compact ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 12))
        return HStack {
            layout {
                Text(strings.format(interval, strings(metric == .total ? "用量" : metric.title))).font(.headline)
                if let selected {
                    Button { select(selected) } label: {
                        HStack(spacing: 6) {
                            Text(verbatim: data.report.buckets[selected].label)
                            Image(systemName: "xmark")
                        }.padding(.horizontal, 6).frame(minHeight: 24)
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityLabel(strings("全部时段")).help(strings("全部时段"))
                } else {
                    Text(verbatim: data.report.timeZone).font(.caption).foregroundStyle(.secondary)
                        .frame(minHeight: 24)
                }
            }
            Spacer(minLength: 4)
            ProviderSegments(title: strings("展示方式")) {
                ProviderSegment(title: strings("趋势"), icon: "chart.bar", selected: !table) { table = false }
                ProviderSegment(title: strings("明细"), icon: "list.bullet", selected: table) { table = true }
            }
        }
    }

    private func select(_ index: Int) {
        selected = selected == index ? nil : index
        expanded = nil
    }

    private var details: some View {
        VStack(spacing: 0) {
            HStack {
                Text(strings("时段"))
                Spacer()
                if !compact { Text(strings("已统计轮次")) }
                ForEach(UsageMetric.allCases, id: \.self) { item in
                    Text(strings(item == .total ? "总量" : item.title)).frame(width: compact ? 65 : 105, alignment: .trailing)
                }
            }.font(.caption).foregroundStyle(.secondary).padding(.horizontal, 4)
            ForEach(data.slots.indices, id: \.self) { index in
                let point = data.slots[index].summary
                Divider()
                Button { select(index) } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(verbatim: data.report.buckets[index].label)
                            if compact { Text(coverage(point)).font(.caption2).foregroundStyle(.secondary) }
                        }
                        Spacer(minLength: 0)
                        if !compact { Text(coverage(point)).font(.caption).foregroundStyle(.secondary) }
                        ForEach(UsageMetric.allCases, id: \.self) { item in
                            Text(value(item.value(point))).fontWeight(metric == item ? .semibold : .regular)
                                .lineLimit(1).minimumScaleFactor(0.6)
                                .frame(width: compact ? 65 : 105, alignment: .trailing)
                        }
                    }
                    .font(.callout).padding(.horizontal, 4).frame(minHeight: compact ? 50 : 36)
                }
                .buttonStyle(.corptieRow(selected: selected == index))
                .accessibilityAddTraits(selected == index ? .isSelected : [])
            }
        }
    }

    @ViewBuilder private var engineList: some View {
        if slice.engines.count == 1, let only = slice.engines.first {
            let layout = compact ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout())
            layout {
                HStack {
                    Text(strings("执行引擎")).foregroundStyle(.secondary)
                    brand(only.id, providerName(only.id))
                }.frame(maxWidth: .infinity, alignment: .leading)
                if let average = slice.average {
                    HStack {
                        Text(strings("每轮平均")).foregroundStyle(.secondary)
                        Text(verbatim: "≈ " + value(average) + " Token").fontWeight(.medium)
                    }
                } else { Text(strings("未回报")).foregroundStyle(.secondary) }
            }
            .font(.callout).padding(.vertical, 16).padding(.horizontal, inset).background(surface)
        } else {
            VStack(alignment: .leading, spacing: 12) {
                Text(strings("执行引擎")).font(.headline)
                HStack {
                    Text(strings("名称"))
                    Spacer()
                    if !compact { Text(strings("已统计轮次")) }
                    Text(strings("总量")).frame(width: compact ? 90 : 120, alignment: .trailing)
                    Text(strings("占比")).frame(width: compact ? 54 : 154, alignment: .trailing)
                }.font(.caption).foregroundStyle(.secondary)
                ForEach(slice.engines, id: \.id) { engine in
                    Divider()
                    HStack {
                        VStack(alignment: .leading, spacing: 3) {
                            brand(engine.id, providerName(engine.id))
                            if compact { Text(coverage(engine.summary)).font(.caption2).foregroundStyle(.secondary) }
                        }
                        Spacer(minLength: 0)
                        if !compact { Text(coverage(engine.summary)).font(.caption).foregroundStyle(.secondary) }
                        Text(value(engine.summary.total)).fontWeight(.medium)
                            .lineLimit(1).minimumScaleFactor(0.65)
                            .frame(width: compact ? 90 : 120, alignment: .trailing)
                        share(engine.summary.total).frame(width: compact ? 54 : 154, alignment: .trailing)
                    }.font(.callout)
                }
            }.padding(inset)
        }
    }

    @ViewBuilder private func share(_ count: Int?) -> some View {
        if let count, let total = slice.summary.total, total > 0 {
            HStack {
                if !compact {
                    GeometryReader { bounds in
                        Capsule().fill(Color.primary.opacity(0.08))
                            .overlay(alignment: .leading) {
                                Capsule().fill(Color.primary.opacity(0.76))
                                    .frame(width: bounds.size.width * CGFloat(count) / CGFloat(total))
                            }
                    }.frame(height: 6).padding(.leading, 15)
                }
                Text(percent(count, total, digits: 1)).frame(width: 50, alignment: .trailing)
            }
        } else {
            Text(count == nil ? strings("未回报") : "—").font(.caption).foregroundStyle(.secondary)
        }
    }

    private func value(_ n: Int?) -> String { n?.formatted() ?? "—" }
    private func percent(_ count: Int, _ total: Int, digits: Int) -> String {
        (Double(count) / Double(total)).formatted(.percent.precision(.fractionLength(0...digits)))
    }

    private func coverage(_ summary: Summary) -> String {
        if summary.turns == 0 { return strings("无记录") }
        return strings.format("已统计 %lld / %lld 轮", summary.measured, summary.turns)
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
