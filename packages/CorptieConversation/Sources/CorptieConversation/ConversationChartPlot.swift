import SwiftUI

/// Normalized inline marks are independent of the column's current width.
/// The expanded viewer and accessible chart keep the native Swift Charts axes.
public struct ConversationChartPlot: Sendable {
    public static let height: CGFloat = 150
    let kind: ConversationChartSpec.Kind
    let labels: [String]
    let values: [String]
    let positions: [Double]
    let zero: Double
    let lines: [[CGPoint]]
    let ticks: [String]
    let legend: [String]

    init(_ spec: ConversationChartSpec) {
        kind = spec.kind
        let data = spec.data
        let y = data.map(\.value)
        let names = data.indices.map { ConversationChartDataText.label(for: data[$0], index: $0) }
        labels = names
        values = data.map { ConversationChartDataText.value(for: $0, unit: nil) }
        // Scale before subtracting so opposite finite extremes do not produce inf.
        func divisor(_ values: [Double]) -> Double {
            let magnitude = values.reduce(0.0) { max($0, abs($1)) }
            return magnitude > 0 ? magnitude : 1
        }
        let scale = divisor(y)
        let scaled = y.map { $0 / scale }
        let minY = min(0, scaled.min() ?? 0)
        let maxY = max(0, scaled.max() ?? 0)
        let span = maxY > minY ? maxY - minY : 1
        zero = -minY / span
        if spec.kind == .pie {
            let total = scaled.reduce(0, +)
            var angle = 0.0
            positions = scaled.map { angle += $0 / total; return angle }
        } else {
            positions = scaled.map { ($0 - minY) / span }
        }
        guard spec.kind == .line else {
            ticks = []; lines = []; legend = []
            return
        }
        let x = data.map { point -> Double in
            switch point.x {
            case .number(let value): return value
            case .date(let date, _): return date.timeIntervalSinceReferenceDate
            case nil: return 0
            }
        }
        let sx = divisor(x)
        let low = (x.min() ?? 0) / sx, high = (x.max() ?? 0) / sx
        var groups: [[CGPoint]] = [], keys: [String] = []
        for i in data.indices {
            let key = data[i].series ?? ""
            if !keys.contains(key) { keys.append(key); groups.append([]) }
            let t = high > low ? (x[i] / sx - low) / (high - low) : 0.5
            if let index = keys.firstIndex(of: key) {
                groups[index].append(CGPoint(x: t, y: 1 - positions[i]))
            }
        }
        lines = groups
        legend = keys.filter { !$0.isEmpty }
        func time(_ i: Int) -> String {
            switch data[i].x {
            case .number(let value): return value.formatted()
            case .date(_, let source): return source
            case nil: return ""
            }
        }
        ticks = [time(x.indices.min(by: { x[$0] < x[$1] }) ?? 0),
                 time(x.indices.max(by: { x[$0] < x[$1] }) ?? 0),
                 (maxY * scale).formatted(), (minY * scale).formatted()]
    }
}

struct ConversationInlinePlot: View {
    let plot: ConversationChartPlot

    var body: some View {
        Canvas(rendersAsynchronously: true) { context, size in
            let colors: [Color] = [.accentColor, .orange, .teal, .purple, .pink, .green, .indigo, .brown]
            func label(_ string: String, _ x: CGFloat, _ y: CGFloat, _ width: CGFloat,
                       color: Color = .secondary) {
                let value = Text(verbatim: string).font(.system(size: 10)).foregroundColor(color)
                context.draw(value, in: CGRect(x: x, y: y, width: max(1, width), height: 14))
            }
            let w = size.width, h = size.height
            switch plot.kind {
            case .bar:
                let step = h / CGFloat(max(1, plot.positions.count))
                let inset = w * 0.28, span = w * 0.48
                let zero = inset + span * plot.zero
                for i in plot.positions.indices {
                    let y = step * (CGFloat(i) + 0.5)
                    let end = inset + plot.positions[i] * span
                    let bar = CGRect(x: min(zero, end), y: y - 6, width: abs(end - zero), height: 12)
                    context.fill(Path(roundedRect: bar, cornerRadius: 2), with: .color(.accentColor))
                    label(plot.labels[i], 0, y - 7, inset - 6)
                    label(plot.values[i], w * 0.78, y - 7, w * 0.22)
                }
            case .line:
                let height = max(1, h - (plot.legend.isEmpty ? 28 : 50))
                let width = max(1, w - 60)
                for row in 0...2 {
                    let y = CGFloat(row) * height / 2 + 7
                    context.fill(Path(CGRect(x: 48, y: y, width: width, height: 0.5)),
                                 with: .color(.secondary.opacity(0.3)))
                }
                label(plot.ticks[2], 0, 0, 46)
                label(plot.ticks[3], 0, height, 46)
                label(plot.ticks[0], 48, height + 14, width / 2)
                if plot.ticks[0] != plot.ticks[1] {
                    label(plot.ticks[1], 48 + width / 2, height + 14, width / 2)
                }
                for (index, points) in plot.lines.enumerated() {
                    let color = colors[index % colors.count]
                    let path = Path { path in
                        for (i, location) in points.enumerated() {
                            let point = CGPoint(x: 48 + width * location.x, y: 7 + height * location.y)
                            if i == 0 { path.move(to: point) } else { path.addLine(to: point) }
                            if points.count == 1 {
                                path.addEllipse(in: CGRect(x: point.x - 2, y: point.y - 2, width: 4, height: 4))
                            }
                        }
                    }
                    context.stroke(path, with: .color(color), lineWidth: 2)
                    if plot.legend.indices.contains(index) {
                        let slot = w / CGFloat(plot.legend.count)
                        label("● " + plot.legend[index], CGFloat(index) * slot, h - 15, slot, color: color)
                    }
                }
            case .pie:
                let r = min(h * 0.46, w * 0.23), center = CGPoint(x: r, y: h / 2)
                for i in plot.positions.indices {
                    let color = colors[i % colors.count]
                    let start = i > 0 ? plot.positions[i - 1] : 0
                    var sector = Path()
                    sector.move(to: center)
                    sector.addArc(center: center, radius: r, startAngle: .degrees(360 * start - 90),
                                  endAngle: .degrees(360 * plot.positions[i] - 90), clockwise: false)
                    sector.closeSubpath()
                    context.fill(sector, with: .color(color))
                    let y = h / 2 + 19 * (CGFloat(i) - CGFloat(plot.positions.count - 1) / 2)
                    label("● " + plot.labels[i] + "  " + plot.values[i], 2 * r + 12, y - 7, w - 2 * r - 12, color: color)
                }
            }
        }
    }
}
