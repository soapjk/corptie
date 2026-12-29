import AppKit
import SwiftUI
import CorptieConversation
import CorptieClientCore

@MainActor
enum NativeMarkdownAttributedText {
    static func make(text: String, style: AppKitChatTimelineRow.NativeStyle,
                     boundary: MessageTextBoundary = .both, typography: ConversationTypography = .classic) -> NSAttributedString {
        let sharedStyle: MessageMarkdown.Style = switch style {
        case .user: .user
        case .agent: .agent
        case .process: .process
        }
        // Reuse the existing cached link preparation used by MarkdownMessageView.
        // Native TextKit does not automatically linkify plain URLs.
        let prepared = style == .process ? text : ClickableMessageText.markdown(from: text, baseDirectory: nil)
        return MessageMarkdown.make(text: prepared, style: sharedStyle, boundary: boundary, typography: typography)
    }
}

/// Full-width Markdown detection is shared with the iPad timeline (`MessageBubbleWidthPolicy`).
enum NativeMarkdownCompatibility {
    static func requiresFullWidthLayout(_ markdown: String) -> Bool {
        MessageBubbleWidthPolicy.requiresFullWidthLayout(markdown)
    }
}

enum ChatTimelineRowRouting {
    enum Route: String, Sendable {
        case native
    }

    static func route(for entry: ChatDisplayEntry) -> Route {
        switch entry.kind {
        case .message:
            return .native
        case .process:
            return .native
        }
    }

    static func displayText(for item: CodexThreadItem) -> String {
        ConversationMessageDisplayText.resolve(text: item.text,
            presentationText: item.presentationText, title: item.title, type: item.type,
            hasImages: item.images?.isEmpty == false)
    }

    static func copyText(for item: CodexThreadItem) -> String {
        ConversationMessageDisplayText.copyText(type: item.type,
            authoritativeText: item.text, presentationText: item.presentationText,
            displayedText: displayText(for: item))
    }
}

@MainActor
final class NativeMarkdownTextCache {
    private struct Key: Hashable {
        let text: String
        let style: AppKitChatTimelineRow.NativeStyle
        let boundary: MessageTextBoundary
    }

    static let shared = NativeMarkdownTextCache()
    private struct Entry { let typography: ConversationTypography; let value: NSAttributedString }
    private var values: [Key: Entry] = [:]
    private var accessByKey: [Key: UInt64] = [:]
    private var accessSequence: UInt64 = 0
    private let limit = 1_000
    private let byteLimit = 16 * 1_024 * 1_024
    private var estimatedBytes = 0

    func value(text: String, style: AppKitChatTimelineRow.NativeStyle,
               boundary: MessageTextBoundary = .both, typography: ConversationTypography = .classic) -> NSAttributedString {
        let key = Key(text: text, style: style, boundary: boundary)
        if let cached = values[key], cached.typography == typography {
            touch(key)
            return cached.value
        }
        if let old = values[key] { estimatedBytes -= estimatedByteCount(for: key, value: old.value) }
        // Share one immutable result across the mounted body and TextKit's
        // sizing workspace. Neither should need to snapshot the parser's buffer.
        let rendered = NativeMarkdownAttributedText.make(text: text, style: style, boundary: boundary, typography: typography)
        let attributed = rendered is NSMutableAttributedString ? NSAttributedString(attributedString: rendered) : rendered
        values[key] = Entry(typography: typography, value: attributed)
        touch(key)
        estimatedBytes += estimatedByteCount(for: key, value: attributed)
        while values.count > limit || estimatedBytes > byteLimit,
              let oldest = accessByKey.min(by: { $0.value < $1.value })?.key {
            if let removed = values.removeValue(forKey: oldest) {
                estimatedBytes = max(0, estimatedBytes - estimatedByteCount(for: oldest, value: removed.value))
            }
            accessByKey[oldest] = nil
        }
        return attributed
    }

    private func touch(_ key: Key) {
        accessSequence &+= 1
        accessByKey[key] = accessSequence
    }

    private func estimatedByteCount(for key: Key, value: NSAttributedString) -> Int {
        // Include the retained key string and headroom for attributed runs/attributes.
        (key.text.utf16.count * 2) + (value.length * 6) + 128 + MessageMarkdown.mathImageCost(in: value)
    }
}

/// The single geometry source for native message text. Both cached row heights
/// and the on-screen body use TextKit with the same container width, padding,
/// and attributed content. This prevents a row from being measured with one
/// wrapping engine and rendered with another.
@MainActor
enum NativeTextKitLayout {
    private final class Workspace {
        let source: NSAttributedString
        let storage: NSTextStorage
        let manager = NSLayoutManager()
        let container = NSTextContainer(containerSize: NSSize(width: 1, height: CGFloat.greatestFiniteMagnitude))

        init(_ source: NSAttributedString) {
            self.source = source
            storage = NSTextStorage(attributedString: source)
            container.lineFragmentPadding = 0
            container.widthTracksTextView = false
            container.heightTracksTextView = false
            manager.addTextContainer(container)
            storage.addLayoutManager(manager)
        }

        func size(of text: NSAttributedString, width: CGFloat, maximumLines: Int) -> NSSize {
            // Support mutable callers too; immutable markdown keeps its glyphs
            // across width changes instead of constructing a new layout stack.
            if text is NSMutableAttributedString, !storage.isEqual(to: text) { storage.setAttributedString(text) }
            // SwiftUI can propose the same width several times in one update.
            // Keep TextKit's existing layout valid across identical proposals.
            let mode: NSLineBreakMode = maximumLines > 0 ? .byTruncatingTail : .byWordWrapping
            let size = NSSize(width: max(1, width), height: .greatestFiniteMagnitude)
            if container.lineBreakMode != mode { container.lineBreakMode = mode }
            if container.maximumNumberOfLines != maximumLines { container.maximumNumberOfLines = maximumLines }
            if container.containerSize != size { container.containerSize = size }
            manager.ensureLayout(for: container)
            let used = manager.usedRect(for: container)
            return NSSize(width: ceil(used.width), height: ceil(used.height))
        }
    }

    // Identity lookup over four workspaces adds no hashing. Bound retained
    // glyph state independently of the existing attributed-string caches.
    private static var workspaces: [Workspace] = []
    private static let maximumCharacters = 200_000

    static func height(of attributedText: NSAttributedString, width: CGFloat, maximumLines: Int = 0) -> CGFloat {
        size(of: attributedText, width: width, maximumLines: maximumLines).height
    }

    static func size(of attributedText: NSAttributedString, width: CGFloat, maximumLines: Int = 0) -> NSSize {
        guard attributedText.length > 0 else { return .zero }
        let workspace: Workspace
        if let index = workspaces.firstIndex(where: { $0.source === attributedText }) {
            workspace = workspaces.remove(at: index)
        } else {
            workspace = Workspace(attributedText)
        }
        let size = workspace.size(of: attributedText, width: width, maximumLines: maximumLines)
        if attributedText.length <= maximumCharacters { workspaces.append(workspace) }
        while workspaces.count > 4 || workspaces.reduce(0, { $0 + $1.storage.length }) > maximumCharacters {
            workspaces.removeFirst()
        }
        return size
    }
}

/// Reuses TextKit's paragraph layout when a plan revision changes only a few
/// checklist lines. The resulting height still comes from the same layout
/// manager as the cold path; no estimated geometry reaches NSTableView.
@MainActor
final class NativePlanChecklistHeightCache {
    private struct TaskEntry {
        let revision: Int
        let collapsed: CGFloat
        let expanded: CGFloat
        let summary: String
        var access: UInt64
    }
    private struct Key: Hashable {
        let widthBucket: Int
        let lifecycle: String
        let locale: Locale
        let explanation: String?
        let totalCount: Int
        let visibleTexts: [String]
    }
    private struct Entry {
        let height: CGFloat
        var access: UInt64
    }
    static let shared = NativePlanChecklistHeightCache()
    private var entries: [Key: Entry] = [:]
    private var taskEntries: [String: TaskEntry] = [:]
    private var sequence: UInt64 = 0
    private(set) var measurementCount = 0
    private(set) var taskPreparationCount = 0

    static func summaryText(for plan: ConversationExecutionPlan) -> String {
        plan.checklistSummary
    }

    func taskHeight(of plan: ConversationExecutionPlan, columns: Int, expanded: Bool) -> CGFloat {
        // Both heights are prepared together on data/width changes. A
        // disclosure click is a constant-time lookup, not a list scan or
        // an offscreen render of every item.
        let key = plan.planId + ":" + String(columns)
        sequence &+= 1
        if var cached = taskEntries[key], cached.revision == plan.revision {
            cached.access = sequence
            taskEntries[key] = cached
            return expanded ? cached.expanded : cached.collapsed
        }
        let heights = TaskExecutionChecklist.heights(plan: plan, columns: columns)
        let entry = TaskEntry(revision: plan.revision, collapsed: heights.collapsed,
                              expanded: heights.expanded, summary: Self.summaryText(for: plan), access: sequence)
        taskEntries[key] = entry
        taskPreparationCount += 1
        if taskEntries.count > 64, let oldest = taskEntries.min(by: { $0.value.access < $1.value.access })?.key {
            taskEntries.removeValue(forKey: oldest)
        }
        return expanded ? entry.expanded : entry.collapsed
    }

    func summary(of plan: ConversationExecutionPlan, width: CGFloat) -> String {
        return summary(of: plan, columns: TaskExecutionChecklist.columns(for: width))
    }

    func summary(of plan: ConversationExecutionPlan, columns: Int) -> String {
        _ = taskHeight(of: plan, columns: columns, expanded: false)
        let key = plan.planId + ":" + String(columns)
        return taskEntries[key]?.summary ?? "执行清单"
    }

    func height(of plan: ConversationExecutionPlan, width: CGFloat, expanded: Bool = false) -> CGFloat {
        if plan.isExecutionChecklist {
            return taskHeight(of: plan, columns: TaskExecutionChecklist.columns(for: width), expanded: expanded)
        }
        let locale = AppLanguageController.shared.locale
        let key = Key(widthBucket: Int((width * 2).rounded()), lifecycle: plan.lifecycle, locale: locale,
            explanation: plan.explanation, totalCount: plan.steps.count,
            visibleTexts: plan.steps.map(\.text))
        sequence &+= 1
        if var entry = entries[key] {
            entry.access = sequence
            entries[key] = entry
            return entry.height
        }
        let host = NSHostingView(rootView: ExecutionPlanChecklist(plan: plan)
            .environment(\.locale, locale)
            .frame(width: width, alignment: .leading))
        host.frame = NSRect(x: 0, y: 0, width: width, height: 1)
        host.layoutSubtreeIfNeeded()
        let height = ceil(host.fittingSize.height)
        measurementCount += 1
        entries[key] = Entry(height: height, access: sequence)
        if entries.count > 64, let oldest = entries.min(by: { $0.value.access < $1.value.access })?.key {
            entries.removeValue(forKey: oldest)
        }
        return height
    }
}

/// Final native row geometry, shared by all retained Session hosts. The cache
/// key includes every input that can affect wrapping, so a row is never shown
/// with an estimated height and corrected after the first paint.
typealias NativeExecutionTimelineStep = ConversationExecutionStep
typealias NativeExecutionTimelineProjection = ConversationExecutionProjection

@MainActor
enum NativeExecutionTimelineAttributedText {
    static func make(steps: [NativeExecutionTimelineStep]) -> NSAttributedString {
        ExecutionTimelineAttributedText.make(steps: steps, localize: { L10n($0) })
    }
}

@MainActor
final class NativeTimelineLayoutCache {
    struct Layout {
        var timeSeparatorHeight: CGFloat = 0
        var typography: ConversationTypography = .classic
        var imageLayout = MessageImageGalleryLayout.layout(geometries: [], width: 0)
        enum RichBlock {
            case markdown(id: String, NSAttributedString, CGFloat)
            case chart(id: String, ConversationChartSpec, CGFloat)
            case table(id: String, ConversationMarkdownTable, ConversationMarkdownTableLayout)

            var id: String {
                switch self {
                case .markdown(let id, _, _), .chart(let id, _, _), .table(let id, _, _): id
                }
            }
        }
        struct ProcessBlock {
            let structured: ExecutionStructuredStepPresentation?
            let step: NativeExecutionTimelineStep
            let attributedText: NSAttributedString
            let textHeight: CGFloat
            let hasOverflow: Bool
            var height: CGFloat { textHeight + 14 + (hasOverflow ? 20 : 0) }
        }
        let attributedText: NSAttributedString
        let richBlocks: [RichBlock]
        let processBlocks: [ProcessBlock]
        var cardWidth: CGFloat
        var textHeight: CGFloat
        let rawStatusHeight: CGFloat
        var rowHeight: CGFloat
        /// Painted card height, excluding the separator and exterior row insets.
        var cardHeight: CGFloat = 0
        var scrollsUserContent = false
        var triggerText: NSAttributedString? = nil
        var triggerTextHeight: CGFloat = 0
        var triggerCanExpand = false
        var naturalWidthMetrics: ChatBubbleWidthPolicy.NaturalWidthMetrics? = nil
        // The last settled scroll width can differ from the column layout's
        // original width when both are below the table's minimum width.
        var heldTableWidth: CGFloat?
        var hasDeferredTables: Bool { heldTableWidth != nil }
        @MainActor var tableViewportWidth: CGFloat {
            heldTableWidth ?? max(20, floor(cardWidth - ChatBubbleWidthPolicy.horizontalPadding))
        }
        var canClipTableToLane = false
        var sourceIdentity: AppKitChatRowReuseIdentity? = nil
        var sourceSessionID: String? = nil
        var chartPlots: [String: ConversationChartPlot] = [:]
        var awaitingBody = false
        var rawStatusText: NSAttributedString? = nil
    }

    static let shared = NativeTimelineLayoutCache()

    func cardWidth(for row: AppKitChatTimelineRow, columnWidth: CGFloat, skin: ConversationSkin,
                   typography: ConversationTypography, metrics: ChatBubbleWidthPolicy.NaturalWidthMetrics?,
                   imageGeometries: [MessageImageGeometry?]? = nil, previousCardWidth: CGFloat? = nil) -> CGFloat {
        let width = columnWidth - ReplyLeadingLayout.additionalCardInset(for: row, skin: skin)
        // Let the shared disclosure measure its text once within the actual lane.
        // Both elapsed time and the failure reason may wrap at narrow widths.
        if !row.isExpanded, MacSharedMessageTextCard.supportsProcess(row) {
            return min(MessageBubbleWidthPolicy.maximumWidth, max(0, width - ReplyLeadingLayout.processLeadingAdjustment))
        }
        if row.withdrawnMessageID != nil {
            return min(164, max(120, width - 8))
        } else if let plan = row.executionPlan, plan.isExecutionChecklist {
            return min(780, max(120, width - 14))
        } else if row.interaction != nil || row.hasInputCard || row.executionPlan != nil {
            return min(ChatBubbleWidthPolicy.functionalCardMaximumWidth, max(120, width - 8))
        } else {
            let natural = ChatBubbleWidthPolicy.cardWidth(for: row, availableWidth: max(120, width), typography: typography,
                prepared: metrics, imageGeometries: imageGeometries, previousCardWidth: previousCardWidth)
            let minimum: CGFloat = row.messageHandlers?.isEmpty == false ? 280
                : row.voice != nil ? ConversationVoicePlayback.minimumWidth + ChatBubbleWidthPolicy.horizontalPadding : 0
            let resolved = max(natural, min(minimum, max(120, width - 8)))
            guard row.nativeStyle == .user else { return resolved }
            // A split view can propose zero width before the first layout.
            return min(resolved, MessageBubbleWidthPolicy.fullAvailableWidth(laneWidth: width * (2.0 / 3.0)))
        }
    }

    // A lone table has no width-dependent text outside its document.
    // Mixed replies still measure their prose on every sampled width.
    private func canClipTableToLane(_ blocks: [Layout.RichBlock], for row: AppKitChatTimelineRow,
                                    skin: ConversationSkin) -> Bool {
        guard blocks.count == 1, case let .table(_, table, _) = blocks[0], !table.exceedsDisplayBudget else {
            return false
        }
        return row.nativeStyle == .agent && row.contentSurfaceRole == .assistant && skin.surface(for: .assistant) != .legacy
            && row.images.isEmpty && row.actions.isEmpty && row.memoryMarkers.isEmpty
            && row.scheduledTrigger == nil && row.executionPlan == nil && !row.hasInputCard && row.interaction == nil
            && row.coordinationProgress == nil && row.messageHandlers?.isEmpty != false
    }

    /// Attach an exact-width body to the existing host. AppKit still sizes
    /// the variable header, actions and status chrome using its constraints.
    func preparedBody(for row: AppKitChatTimelineRow, skin: ConversationSkin,
                      typography: ConversationTypography, width: CGFloat,
                      metrics: ChatBubbleWidthPolicy.NaturalWidthMetrics,
                      snapshot: ConversationMessageRenderer.Snapshot?) -> Layout {
        var text = NSAttributedString(string: "")
        var rich: [Layout.RichBlock] = []
        var plots: [String: ConversationChartPlot] = [:]
        var heldTableWidth: CGFloat?
        var height: CGFloat = 0
        if let snapshot {
            if snapshot.fragments.count == 1, let fragment = snapshot.fragments.first,
               case .markdown = fragment.block.content, let body = fragment.text {
                text = body.value
                height = fragment.height
            } else {
                for fragment in snapshot.fragments {
                    switch fragment.block.content {
                    case .markdown, .invalidChart:
                        if let run = fragment.text {
                            rich.append(.markdown(id: fragment.id, run.value, fragment.height))
                        }
                    case .table(let table):
                        if let layout = fragment.table {
                            rich.append(.table(id: fragment.id, table, layout))
                            if !table.exceedsDisplayBudget, layout.viewportWidth != max(20, floor(snapshot.width)) {
                                heldTableWidth = layout.viewportWidth
                            }
                        }
                    case .chart(let spec, _):
                        plots[fragment.id] = fragment.plot
                        rich.append(.chart(id: fragment.id, spec, 0))
                    }
                }
            }
        }
        var layout = Layout(typography: typography, attributedText: text, richBlocks: rich, processBlocks: [],
                            cardWidth: width, textHeight: height, rawStatusHeight: 0, rowHeight: 0)
        layout.chartPlots = plots
        layout.heldTableWidth = heldTableWidth
        layout.awaitingBody = snapshot == nil
        layout.imageLayout = snapshot?.images ?? MessageImageGalleryLayout.layout(
            geometries: row.imageGeometries, width: max(20, width - ChatBubbleWidthPolicy.horizontalPadding))
        layout.sourceIdentity = AppKitChatRowReuseIdentity(id: row.id, contentRevision: row.contentRevision)
        layout.sourceSessionID = row.sessionID
        layout.naturalWidthMetrics = metrics
        layout.timeSeparatorHeight = skin.showsTimelineTimeSeparators ? row.timeSeparatorHeight : 0
        layout.canClipTableToLane = canClipTableToLane(rich, for: row, skin: skin)
        return layout
    }

    func intrinsicContent(for row: AppKitChatTimelineRow, columnWidth: CGFloat,
                          skin: ConversationSkin, reusing previous: Layout? = nil,
                          holdingTablesFrom held: Layout? = nil,
                          resize: MessageResizePlan? = nil, heights: [CGFloat] = [],
                          resolvedCardWidth: CGFloat? = nil, imageGeometries: [MessageImageGeometry?]? = nil) -> Layout {
        let typography = row.readingTypography(skin.typography(for: row.nativeStyle == .user ? .user : .assistant))
        let identity = AppKitChatRowReuseIdentity(id: row.id, contentRevision: row.contentRevision)
        let reusable = previous.flatMap {
            $0.typography == typography && $0.sourceIdentity == identity && $0.sourceSessionID == row.sessionID ? $0 : nil
        }
        // The plan only attaches a baseline to an ordinary, already mounted text leaf.
        // Keep its resolved content and metrics, without constructing empty image or block layouts.
        if var layout = reusable, let resize, resize.baseline != nil, let index = resize.prose,
           resolvedCardWidth == resize.cardWidth, heights.indices.contains(index),
           heights[index] > 0, heights[index].isFinite, row.images.isEmpty,
           layout.timeSeparatorHeight == (skin.showsTimelineTimeSeparators ? row.timeSeparatorHeight : 0) {
            layout.cardWidth = resize.cardWidth
            layout.textHeight = heights[index]
            return layout
        }
        let naturalWidthMetrics = ChatBubbleWidthPolicy.prepareWidth(for: row, typography: typography,
            reusing: reusable?.naturalWidthMetrics)
        let geometry = imageGeometries ?? row.imageGeometries
        let cardWidth = (reusable == nil ? nil : resolvedCardWidth) ?? self.cardWidth(
            for: row, columnWidth: columnWidth, skin: skin, typography: typography,
            metrics: naturalWidthMetrics, imageGeometries: geometry)
        let textWidth = max(20, cardWidth - ChatBubbleWidthPolicy.horizontalPadding)
        let prepared = reusable != nil && resize?.cardWidth == cardWidth ? resize : nil
        func height(_ index: Int?) -> CGFloat {
            guard let index, heights.indices.contains(index) else { return 0 }
            return heights[index]
        }
        let processBlocks: [Layout.ProcessBlock] = reusable?.processBlocks ?? (row.nativeStyle == .process && row.isExpanded && !row.hasVirtualProcessChildren
            && !(row.processStep.map(ExecutionToolFields.supports) ?? false)
            ? row.processSteps.map { step in
                let structured = step.tool != nil || step.changeSet != nil
                    ? ExecutionStructuredStepPresentation(step: step) : nil
                let detail = !step.isCommentary && step.plan == nil && structured == nil ? ExecutionStepDetailPresentation(step: step) : nil
                return Layout.ProcessBlock(structured: structured, step: step,
                    attributedText: step.isCommentary ? NativeMarkdownTextCache.shared.value(text: step.detail ?? step.title,
                        style: .agent, typography: typography) : detail.map { NativeExecutionTimelineAttributedText.make(steps: [$0.displayedStep]) }
                        ?? NSAttributedString(string: ""), textHeight: 0,
                    hasOverflow: structured?.hasOverflow ?? detail?.hasOverflow ?? false)
            } : [])
        let candidates = reusable == nil && !row.hasInputCard && row.nativeStyle != .process && MacSharedMessageTextCard.supports(row) &&
            (row.nativeText.contains("|") || row.nativeText.contains("```corptie-chart"))
            ? ConversationChartBlockCache.shared.locatedBlocks(messageID: row.id, authoritativeText: row.nativeText) : []
        let hasRich = reusable.map { !$0.richBlocks.isEmpty } ?? candidates.contains { block in
            if case .markdown = block.content { return false }; return true
        }
        let sameWidth = reusable?.cardWidth == cardWidth
        var heldTableWidth: CGFloat?
        func hold(_ block: Layout.RichBlock) -> Layout.RichBlock {
            if case let .table(_, data, _) = block, !data.exceedsDisplayBudget, let held {
                let width = held.tableViewportWidth
                if width != floor(textWidth) { heldTableWidth = width }
            }
            return block
        }
        let rich: [Layout.RichBlock] = reusable.map { old in
            old.richBlocks.map { block in
                if case let .table(id, table, layout) = block {
                    // Both paths change the document. While dragging, even a
                    // synchronous fallback must leave the old cells intact.
                    if held != nil { return hold(block) }
                    let plan = prepared?.tables[id]
                    if plan?.changesColumns == false || layout.viewportWidth == floor(textWidth) { return block }
                    let next = plan?.resolve(heights: heights) ?? layout.resized(to: textWidth)
                    return .table(id: id, table, next)
                }
                if case let .markdown(id, text, _) = block {
                    if sameWidth { return block }
                    return .markdown(id: id, text, height(prepared?.markdown[id]))
                }
                return block
            }
        } ?? (hasRich ? candidates.enumerated().map { index, block in
            let boundary = MessageTextBoundary.fragment(index: index, count: candidates.count)
            switch block.content {
            case .markdown(let text):
                return .markdown(id: block.id, NativeMarkdownTextCache.shared.value(text: text,
                    style: row.nativeStyle, boundary: boundary, typography: typography), 0)
            case .invalidChart(let original, let reason):
                return .markdown(id: block.id, NativeMarkdownTextCache.shared.value(text: "> \(reason)\n\n\(original)",
                    style: row.nativeStyle, boundary: boundary, typography: typography), 0)
            case .chart(let spec, _): return .chart(id: block.id, spec, 0)
            case .table(let table):
                let style: MessageMarkdown.Style = row.nativeStyle == .user ? .user : .agent
                // A streaming revision can replace the row while the window
                // is moving. Keep finished tables and render new data at the
                // previous width until the gesture ends.
                if let held, held.sourceIdentity?.id == row.id, held.sourceSessionID == row.sessionID,
                   held.typography == typography, held.richBlocks.indices.contains(index),
                   case let .table(id, old, geometry) = held.richBlocks[index], id == block.id {
                    if old.originalText == table.originalText { return hold(held.richBlocks[index]) }
                    return hold(.table(id: id, table, .measured(table, width: geometry.viewportWidth,
                        style: style, typography: typography)))
                }
                return .table(id: block.id, table, .measured(table, width: heldTableWidth ?? textWidth,
                    style: style, typography: typography))
            }
        } : [])
        let text = reusable?.attributedText ?? (row.withdrawnMessageID != nil
            ? NSAttributedString(string: row.nativeText, attributes: [.font: NSFont.systemFont(ofSize: 12), .foregroundColor: NSColor.secondaryLabelColor])
            : row.isCollaboration && row.expandableTurnId != nil && !row.isExpanded
            ? NSAttributedString(string: row.nativeText, attributes: [
                .font: NSFont.systemFont(ofSize: typography.bodySize), .foregroundColor: NSColor.labelColor])
            : row.hasInputCard || row.executionPlan != nil || row.coordinationProgress != nil || row.isCoordinationCard
            || !processBlocks.isEmpty || hasRich || (row.nativeStyle == .process && !row.isExpanded)
            ? NSAttributedString(string: "")
            : NativeMarkdownTextCache.shared.value(text: row.nativeText, style: row.nativeStyle, typography: typography))
        var content = Layout(typography: typography,
            imageLayout: MessageImageGalleryLayout.layout(geometries: geometry, width: textWidth),
            attributedText: text, richBlocks: rich, processBlocks: processBlocks,
            cardWidth: cardWidth, textHeight: sameWidth ? (reusable?.textHeight ?? 0) : height(prepared?.prose),
            rawStatusHeight: 0, rowHeight: 0)
        content.heldTableWidth = heldTableWidth
        content.chartPlots = reusable?.chartPlots ?? [:]
        content.canClipTableToLane = canClipTableToLane(rich, for: row, skin: skin)
        content.naturalWidthMetrics = naturalWidthMetrics
        content.sourceIdentity = identity
        content.sourceSessionID = row.sessionID
        content.rawStatusText = reusable?.rawStatusText ?? (row.rawStatusText.isEmpty ? nil
            : NSAttributedString(string: row.rawStatusText, attributes: [
                .font: NSFont.monospacedSystemFont(ofSize: 9.5, weight: .regular),
                .foregroundColor: NSColor(calibratedRed: 0.38, green: 0.41, blue: 0.43, alpha: 1)]))
        if skin.showsTimelineTimeSeparators { content.timeSeparatorHeight = row.timeSeparatorHeight }
        if let trigger = row.scheduledTrigger, trigger.receipt == nil {
            let paragraph = NSMutableParagraphStyle(); paragraph.lineBreakMode = .byCharWrapping
            let message = reusable?.triggerText ?? NSAttributedString(string: trigger.text, attributes: [
                .font: NSFont.systemFont(ofSize: 11, weight: .medium),
                .foregroundColor: NSColor.labelColor, .paragraphStyle: paragraph])
            content.triggerText = message
            // Overflow eligibility is a local preview policy, not a row-height
            // truth. The actual body and expanded text still size themselves.
            content.triggerCanExpand = NativeTextKitLayout.height(of: message, width: textWidth)
                > NativeTextKitLayout.height(of: message, width: textWidth, maximumLines: 3)
        }
        return content
    }

}
