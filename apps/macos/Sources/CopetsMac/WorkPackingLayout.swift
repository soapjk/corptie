import SwiftUI
import RectanglePacking

struct ProjectPackingID: LayoutValueKey { static let defaultValue = "" }

/// Native grid owns Task arrangement; the existing canvas only places Projects.
/// Width depends on viewport and count, never streamed text or selection.
enum ProjectTaskGridMetrics {
    static let minimumCardWidth: CGFloat = 192
    static let maximumCardWidth: CGFloat = 264
    static let spacing: CGFloat = 8
    static let groupHorizontalPadding: CGFloat = 24
    static let maximumContentWidth: CGFloat = 792 - groupHorizontalPadding

    static func contentWidth(itemCount: Int, availableWidth: CGFloat) -> CGFloat {
        let count = CGFloat(min(3, max(1, itemCount)))
        let preferred = min(maximumContentWidth, count * maximumCardWidth + (count - 1) * spacing)
        let available = availableWidth.isFinite ? max(1, availableWidth - groupHorizontalPadding) : preferred
        return min(preferred, available)
    }
}

struct ProjectTaskCardGrid<Content: View>: View {
    let itemCount: Int
    let availableWidth: CGFloat
    @ViewBuilder let content: Content

    var body: some View {
        let width = ProjectTaskGridMetrics.contentWidth(itemCount: itemCount, availableWidth: availableWidth)
        LazyVGrid(columns: [GridItem(.adaptive(minimum: min(ProjectTaskGridMetrics.minimumCardWidth, width),
                                               maximum: ProjectTaskGridMetrics.maximumCardWidth),
                                    spacing: ProjectTaskGridMetrics.spacing, alignment: .top)],
                  alignment: .leading, spacing: ProjectTaskGridMetrics.spacing) {
            content
        }
        .frame(width: width, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// Only the outer Project surface uses packing. No timers, preferences, per-card
/// observers or transcript reads participate in geometry.
struct ProjectPackingLayout: Layout {
    var selectedProjectID: String?
    var refreshRevision: Int
    var spacing: CGFloat = 12
    var contentLayout = false
    var availableWidth: CGFloat? = nil

    struct Cache {
        var measured = false
        var measuredWidth: CGFloat = -1
        var engine = ProjectPackingEngine()
        var items: [ProjectPackingEngine.Item] = []
        var contentWidth: CGFloat = 0
    }

    func makeCache(subviews: Subviews) -> Cache { Cache() }
    func updateCache(_ cache: inout Cache, subviews: Subviews) {
        // Remeasure changed content before deciding whether packing needs to run.
        cache.measured = false
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) -> CGSize {
        if proposal.width == 0 { return .zero }
        update(width: proposal.width, subviews: subviews, cache: &cache)
        return CGSize(width: cache.measuredWidth, height: cache.engine.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Cache) {
        guard bounds.width > 0 else { return }
        update(width: bounds.width, subviews: subviews, cache: &cache)
        for (index, subview) in subviews.enumerated() {
            let frame = cache.engine.frames[index]
            subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                anchor: .topLeading, proposal: ProposedViewSize(frame.size))
        }
    }

    private func update(width proposed: CGFloat?, subviews: Subviews, cache: inout Cache) {
        if !cache.measured {
            cache.items = subviews.map { view -> ProjectPackingEngine.Item in
                let ideal = view.sizeThatFits(.unspecified)
                let itemWidth = ProjectCardGrid.width(ideal: ideal.width, maximum: contentLayout ? 384 : 792)
                let measured = view.sizeThatFits(ProposedViewSize(width: itemWidth, height: nil))
                return .init(id: view[ProjectPackingID.self],
                    size: CGSize(width: itemWidth, height: max(1, ceil(measured.height.isFinite ? measured.height : 1))))
            }
            cache.contentWidth = contentLayout ? ProjectCardGrid.contentWidth(items: cache.items, gap: spacing)
                : (cache.items.map(\.size.width).max() ?? 192)
            cache.measured = true
        }
        let requested = availableWidth ?? proposed ?? cache.contentWidth
        let width = contentLayout ? cache.contentWidth : max(cache.items.map(\.size.width).max() ?? 1,
            requested.isFinite ? floor(requested) : cache.contentWidth)
        do {
            cache.engine.update(items: cache.items, width: width, spacing: spacing,
                selectedProjectID: selectedProjectID, refreshRevision: refreshRevision)
            cache.measuredWidth = width
            cache.measured = true
        }
    }
}

enum ProjectCardGrid {
    static func width(ideal: CGFloat, maximum: CGFloat = 792) -> CGFloat {
        min(maximum, max(192, ceil((ideal.isFinite ? ideal : 192) / 24) * 24))
    }
    static func contentWidth(items: [ProjectPackingEngine.Item], gap: CGFloat) -> CGFloat {
        let minimum = items.map(\.size.width).max() ?? 192
        guard items.count > 1 else { return minimum }
        // Bounded content-only alternatives; never use the viewport to size a Project.
        let candidates = Set([minimum, max(minimum, 384), max(minimum, 576), max(minimum, 768)]).sorted()
        if items.count > 64 { return candidates.last! }
        var best = minimum, area = CGFloat.infinity
        for candidate in candidates {
            var engine = ProjectPackingEngine()
            engine.update(items: items, width: candidate, spacing: gap, selectedProjectID: nil, refreshRevision: 0)
            let score = candidate * engine.height
            if score < area { area = score; best = candidate }
        }
        return best
    }
}

/// Pure geometry + a thin C bridge to upstream MaxRects. Input order stays
/// deterministic even when a later card fills a hole above an earlier card.
struct ProjectPackingEngine {
    struct Item: Equatable { let id: String; let size: CGSize }
    private(set) var frames: [CGRect] = []
    private(set) var height: CGFloat = 0
    private(set) var packingCount = 0
    private(set) var refreshRevision = -1
    private var items: [Item] = []
    private var width: CGFloat = -1
    private var spacing: CGFloat = -1

    mutating func update(items next: [Item], width nextWidth: CGFloat, spacing nextSpacing: CGFloat,
        selectedProjectID: String?, refreshRevision nextRefresh: Int) {
        guard next != items || nextWidth != width || nextSpacing != spacing || nextRefresh != refreshRevision else { return }
        let gap = max(0, ceil(nextSpacing))
        var output = Array(repeating: CorptiePackedRect(), count: next.count)
        let safe = nextWidth.isFinite && nextWidth > 0 && nextWidth + gap <= 32768 && next.count <= 1024
            && next.allSatisfy { $0.size.width.isFinite && $0.size.height.isFinite && $0.size.width > 0
                && $0.size.width <= nextWidth && $0.size.height > 0 && $0.size.height + gap <= 1000000 }
        var success = false
        if safe {
            let input = next.map { item -> CorptiePackedRect in
                return CorptiePackedRect(x: -1,
                    y: -1,
                    width: Int32(ceil(item.size.width) + gap), height: Int32(ceil(item.size.height) + gap))
            }
            success = input.withUnsafeBufferPointer { buffer in
                output.withUnsafeMutableBufferPointer {
                    corptie_pack_rectangles(Int32(floor(nextWidth) + gap), buffer.baseAddress,
                        Int32(next.count), -1, $0.baseAddress) == 1
                }
            }
        }
        packingCount += 1
        if success {
            frames = zip(next, output).map { item, result in
                CGRect(origin: CGPoint(x: Int(result.x), y: Int(result.y)), size: item.size)
            }
        } else {
            // Bounded fallback for extreme inventories/native rejection:
            // show every card, never silently drop or overlap an item.
            var y: CGFloat = 0
            frames = next.map { item in
                defer { y += item.size.height + gap }
                return CGRect(origin: CGPoint(x: 0, y: y), size: item.size)
            }
        }
        height = frames.map(\.maxY).max() ?? 0
        items = next; width = nextWidth; spacing = nextSpacing; refreshRevision = nextRefresh
    }
}
