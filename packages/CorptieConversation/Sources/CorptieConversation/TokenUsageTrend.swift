import CorptieClientCore
import SwiftUI

struct TokenUsageTrend: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.locale) private var locale
    @Environment(\.colorScheme) private var scheme
    let data: TokenUsageData
    let metric: UsageMetric
    let compact: Bool
    let selected: Int?
    let select: (Int) -> Void

    private var bar: Color { Color(white: scheme == .dark ? 0.59 : 0.54) }
    private var height: CGFloat { compact ? 166 : 248 }
    private var axisWidth: CGFloat { compact ? 48 : 66 }

    var body: some View {
        let scale = data.trend(metric)
        let focus = selected ?? scale.peak
        let caption = strings(data.report.days == 1 ? "本小时截至 %@" : "今天截至 %@")
        let time = data.report.localDate(data.report.asOfMs, locale: locale, timeOnly: true)
        VStack(alignment: .leading, spacing: 12) {
            GeometryReader { bounds in
                let width = max(0, bounds.size.width - axisWidth)
                let count = data.slots.count
                let step = width / CGFloat(count)
                let stride = max(1, Int(ceil(50 / max(1, step))))
                ZStack(alignment: .topLeading) {
                    ForEach(0...4, id: \.self) { tick in
                        HStack(spacing: 0) {
                            Text(axis(Double(tick) * scale.step))
                                .font(.caption).foregroundStyle(.secondary)
                                .lineLimit(1).minimumScaleFactor(0.65)
                                .padding(.trailing, compact ? 6 : 12)
                                .frame(width: axisWidth, alignment: .trailing)
                            Path { path in
                                path.move(to: CGPoint(x: 0, y: 0.5))
                                path.addLine(to: CGPoint(x: width, y: 0.5))
                            }
                            .stroke(Color.primary.opacity(0.14),
                                    style: StrokeStyle(lineWidth: 1, dash: tick == 0 ? [] : [4, 3]))
                            .frame(width: width, height: 1)
                        }
                        .position(x: bounds.size.width / 2, y: height * CGFloat(4 - tick) / 4)
                        .accessibilityHidden(true)
                    }
                    HStack(spacing: 0) {
                        ForEach(data.slots.indices, id: \.self) { i in
                            slot(i, focused: i == focus, width: step, top: scale.step * 4,
                                 tick: i % stride == 0)
                        }
                    }.padding(.leading, axisWidth)
                    if let focus, let number = metric.value(data.slots[focus].summary), number > 0 {
                        let half = min(width / 2, compact ? 56 : 84)
                        let center = min(width - half, max(half, (CGFloat(focus) + 0.5) * step))
                        Text(focusLabel(focus, number))
                            .font(.caption.weight(.medium)).lineLimit(1).minimumScaleFactor(0.7)
                            .foregroundStyle(scheme == .dark ? Color.black : .white)
                            .padding(.horizontal, 9).padding(.vertical, 6)
                            .background(Color.primary, in: RoundedRectangle(cornerRadius: 6))
                            .frame(width: half * 2)
                            .position(x: axisWidth + center, y: height * (1 - CGFloat(Double(number) / (scale.step * 4))) - 19)
                            .allowsHitTesting(false)
                    }
                }
            }
            .frame(height: height + 28).padding(.top, 30)
            HStack(spacing: 8) {
                Stripes().stroke(bar, lineWidth: 2).frame(width: 12, height: 12).clipped()
                Text(String(format: caption, time))
                Spacer(minLength: 0)
                if !compact { Text(strings("点选时段查看详情")) }
            }.font(.caption).foregroundStyle(.secondary)
        }
    }

    private func slot(_ i: Int, focused: Bool, width: CGFloat, top: Double, tick: Bool) -> some View {
        let summary = data.slots[i].summary
        let number = metric.value(summary)
        let label = data.report.buckets[i].label
        let live = i == data.slots.count - 1
        let ink = focused ? Color.primary.opacity(0.88) : bar
        let gap = summary.turns == 0 ? "无记录" : (summary.measured == 0 ? "未回报" : "分项不全")
        let detail = number.map { $0.formatted() + " Token" } ?? strings(gap)
        return Button { select(i) } label: {
            ZStack(alignment: .bottom) {
                if let number, number > 0 {
                    Group {
                        if live { Stripes().stroke(ink, lineWidth: 2) }
                        else { Rectangle().fill(ink) }
                    }
                    .frame(width: min(36, width * 0.58), height: max(1, height * CGFloat(Double(number) / top)))
                    .clipShape(UnevenRoundedRectangle(topLeadingRadius: 4, topTrailingRadius: 4))
                } else if number != nil || width >= 62 || summary.turns > 0 || selected == i {
                    Text(number == 0 ? "0" : (width >= 62 ? strings(gap) : "—"))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1).padding(.bottom, 6)
                }
            }
            .frame(width: width, height: height, alignment: .bottom)
            .background(selected == i ? Color.primary.opacity(0.055) : .clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .accessibilityLabel(label).accessibilityValue(detail)
        .accessibilityAddTraits(selected == i ? .isSelected : [])
        .help(label + " · " + detail)
        .overlay(alignment: .bottom) {
            if tick {
                Text(verbatim: String(label.prefix(5)))
                    .font(.caption).fontWeight(focused ? .semibold : .regular)
                    .foregroundStyle(focused ? Color.primary : .secondary)
                    .fixedSize().offset(x: live ? min(0, (width - 44) / 2) : 0, y: 24)
                    .allowsHitTesting(false).accessibilityHidden(true)
            }
        }
    }

    private func focusLabel(_ i: Int, _ value: Int) -> String {
        let buckets = data.report.buckets
        let label = buckets[i].label
        if selected != nil { return label + " · " + value.formatted() }
        let next = data.report.days == 1 && i + 1 < buckets.count ? " – " + buckets[i + 1].label : ""
        return strings("峰值") + "  " + label + next
    }

    private func axis(_ value: Double) -> String {
        if locale.language.languageCode == "zh" {
            if value >= 100_000_000 { return (value / 100_000_000).formatted() + " 亿" }
            if value >= 10_000 { return (value / 10_000).formatted() + " 万" }
        }
        return value.formatted(.number.locale(locale).notation(.compactName))
    }

    private struct Stripes: Shape {
        func path(in rect: CGRect) -> Path {
            Path { path in
                for x in stride(from: rect.minX - rect.height, through: rect.maxX, by: 5) {
                    path.move(to: CGPoint(x: x, y: rect.maxY))
                    path.addLine(to: CGPoint(x: x + rect.height, y: rect.minY))
                }
            }
        }
    }
}
