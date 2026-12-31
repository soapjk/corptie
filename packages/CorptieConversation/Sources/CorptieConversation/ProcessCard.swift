import SwiftUI
import Observation
import CorptieClientCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// The AppKit clock updates just the elapsed label of a mounted row.
@MainActor @Observable
public final class ProcessElapsedTime {
    public var text: String?
    public var isActive = true
    public init() {}
}

/// Viewport geometry for the one visible, expanded process card that can be
/// collapsed after its ordinary disclosure header has scrolled away.
public struct ProcessCollapseCandidate: Equatable, Sendable {
    public let id: String
    public let frame: CGRect
    public let headerHeight: CGFloat

    public init(id: String, frame: CGRect, headerHeight: CGFloat) {
        self.id = id
        self.frame = frame
        self.headerHeight = headerHeight
    }
}

public struct ProcessCollapsePlacement: Equatable, Sendable {
    public let id: String
    public let origin: CGPoint
}

public enum ProcessCollapsePlacementPolicy {
    public static func placement(candidates: [ProcessCollapseCandidate], viewport: CGRect,
                                 handleSize: CGSize, margin: CGFloat = 10) -> ProcessCollapsePlacement? {
        guard viewport.width > 0, viewport.height > 0 else { return nil }
        let centerY = viewport.midY
        var selected: (placement: ProcessCollapsePlacement, containsCenter: Bool, visibleHeight: CGFloat)?
        for candidate in candidates {
            let visible = candidate.frame.intersection(viewport)
            guard !visible.isNull, visible.height >= max(68, handleSize.height + 2 * margin),
                  visible.width >= handleSize.width + 2 * margin,
                  candidate.frame.minY + candidate.headerHeight <= viewport.minY - 8 else { continue }
            let placement = ProcessCollapsePlacement(id: candidate.id, origin: CGPoint(
                x: visible.maxX - handleSize.width - margin,
                y: visible.maxY - handleSize.height - margin
            ))
            let containsCenter = visible.minY <= centerY && visible.maxY >= centerY
            if let current = selected {
                if current.containsCenter && !containsCenter { continue }
                if current.containsCenter == containsCenter,
                   current.visibleHeight >= visible.height { continue }
            }
            selected = (placement, containsCenter, visible.height)
        }
        return selected?.placement
    }
}

/// SwiftUI chooses the intrinsic summary when it fits and wraps it at the lane boundary.
public struct ProcessCardLayout<Content: View>: View {
    private let expanded: Bool
    private let laneWidth: CGFloat
    private let content: Content

    public init(expanded: Bool, laneWidth: CGFloat, @ViewBuilder content: () -> Content) {
        self.expanded = expanded
        self.laneWidth = laneWidth
        self.content = content()
    }

    public var body: some View {
        let limit = laneWidth > 0 ? max(0, laneWidth - 4) : MessageBubbleWidthPolicy.maximumWidth - 4
        if expanded {
            content.frame(width: min(limit, MessageBubbleWidthPolicy.maximumProcessWidth), alignment: .leading)
        } else {
            CollapsedProcessLayout(limit: limit) { content }
        }
    }
}

/// An intrinsic-height host can propose an unspecified width. The header must
/// wrap at the actual lane boundary even during that first measurement.
private struct CollapsedProcessLayout: Layout {
    let limit: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let card = subviews.first else { return .zero }
        let natural = card.sizeThatFits(.unspecified)
        let width = min(limit, max(MessageBubbleWidthPolicy.minimumWidth, ceil(natural.width)))
        let height = natural.width <= width ? natural.height
            : card.sizeThatFits(.init(width: width, height: nil)).height
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, anchor: .topLeading,
                             proposal: .init(width: bounds.width, height: nil))
    }
}

struct ConversationDisclosureButton<Label: View>: View {
    let expanded: Bool
    let action: () -> Void
    @ViewBuilder var label: () -> Label

    var body: some View {
        Button(action: action, label: label)
            .buttonStyle(.corptieContainer)
            .accessibilityValue(Text(expanded ? "已展开" : "已收起", bundle: .module))
    }
}

/// Shared by the execution and automation disclosures in the mobile timeline.
struct CompactDisclosureHeader: View {
    let icon: String
    let title: String
    let detail: String
    let expanded: Bool
    var status: String? = nil
    @ScaledMetric(relativeTo: .subheadline) var titleSize: CGFloat = 15
    @ScaledMetric(relativeTo: .footnote) var detailSize: CGFloat = 13
    @ScaledMetric(relativeTo: .caption) var chevronSize: CGFloat = 10

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: icon)
                .font(.system(size: 16)).frame(width: 18)
                .accessibilityHidden(true)
            let name = Text(verbatim: title).font(.system(size: titleSize, weight: .semibold)).foregroundStyle(Color.primary)
            let info = Text(verbatim: detail).font(.system(size: detailSize).monospacedDigit())
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    name.fixedSize()
                    Spacer(minLength: 0)
                    info.fixedSize()
                }
                VStack(alignment: .leading, spacing: 2) {
                    name
                    if !detail.isEmpty { info }
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            ProcessDisclosureChevron(expanded: expanded)
                .font(.system(size: chevronSize, weight: .medium))
                .fixedSize()
                .accessibilityHidden(true)
        }
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.leading)
        .frame(minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(verbatim: [title, status, detail].compactMap { $0 }.joined(separator: " ")))
    }
}

public struct ProcessCard<Details: View>: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .caption) private var summarySize: CGFloat = 12
    @ScaledMetric(relativeTo: .body) private var activitySize: CGFloat = 13

    private let presentation: ConversationProcessPresentation
    private let layout: ConversationProcessLayout
    private let compact: Bool
    private let toolLabel: ExecutionToolLabel?
    private let phases: [ExecutionPhase]
    private let languageCode: String
    private let failureDetail: String?
    private let elapsedOverride: ProcessElapsedTime?
    private let liveElapsed: ((Date) -> String)?
    private let isActive: Bool
    private let expanded: Bool
    private let progressLabel: String?
    private let toggle: (() -> Void)?
    private let details: () -> Details

    public init(presentation: ConversationProcessPresentation, phases: [ExecutionPhase], languageCode: String,
                layout: ConversationProcessLayout = .turn, steps: [ConversationExecutionStep] = [], compact: Bool = false,
                failureDetail: String? = nil, elapsedOverride: ProcessElapsedTime? = nil,
                liveElapsed: ((Date) -> String)? = nil, isActive: Bool = true,
                expanded: Bool, progressLabel: String? = nil, toggle: (() -> Void)?,
                @ViewBuilder details: @escaping () -> Details) {
        self.presentation = presentation
        self.layout = layout
        self.compact = compact
        self.toolLabel = layout == .tools
            ? ExecutionToolLabel.summary(steps[...], live: presentation.state == .running,
                                         language: languageCode, compact: compact) : nil
        self.phases = phases
        self.languageCode = languageCode
        self.failureDetail = failureDetail
        self.elapsedOverride = elapsedOverride
        self.liveElapsed = liveElapsed
        self.isActive = isActive
        self.expanded = expanded && toggle != nil
        self.progressLabel = progressLabel
        self.toggle = toggle
        self.details = details
    }

    private var symbol: String {
        guard presentation.state == .running else { return presentation.state.symbolName }
        return phases.last?.category == .command ? "terminal" : "list.bullet"
    }

    private var disclosureHeight: CGFloat {
        if compact, toggle != nil { return 44 }
        #if os(iOS)
        return toggle == nil ? 24 : 44
        #else
        return 22
        #endif
    }

    private var history: (title: String, metrics: String?)? {
        if compact, layout == .turn, presentation.state == .completed, toggle != nil {
            return (strings("执行过程"), presentation.completionMetrics(phases: phases, languageCode: languageCode))
        }
        return presentation.historyLabel(phases: phases, languageCode: languageCode).map { ($0, nil) }
    }

    @ViewBuilder private func header(_ summary: String, metrics: String? = nil) -> some View {
        if let metrics {
            let detail = [metrics, progressLabel].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            CompactDisclosureHeader(icon: "checkmark.circle", title: summary, detail: detail,
                                    expanded: expanded, status: strings("已完成"))
        } else {
            HStack(spacing: 6) {
                Image(systemName: presentation.state == .completed ? "checkmark.circle" : symbol)
                    .foregroundStyle(presentation.state == .failed ? Color.red : .secondary)
                    .font(.system(size: compact ? 16 : summarySize))
                    .frame(width: compact ? 18 : nil)
                    .accessibilityHidden(true)
                Text(verbatim: summary)
                    .lineLimit(nil)
                    .lineSpacing(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                if let progressLabel {
                    Text(verbatim: progressLabel).lineLimit(1)
                }
                #if os(iOS)
                if toggle != nil { Spacer(minLength: 0) }
                #endif
                if toggle != nil {
                    ProcessDisclosureChevron(expanded: expanded)
                        .font(.system(size: summarySize - 2, weight: .medium))
                        .fixedSize()
                        .accessibilityHidden(true)
                }
            }
            .font(.system(size: summarySize)).monospacedDigit()
            .foregroundStyle(.secondary)
            .frame(minHeight: disclosureHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
    }

    private var liveHeader: some View {
        HStack(spacing: 6) {
            TaskActivityIndicator(activity: .processing, isActive: elapsedOverride?.isActive ?? isActive,
                                  runningColor: colorScheme == .dark ? .white : .black)
                .frame(width: 18)
                .accessibilityHidden(true)
            Text(verbatim: strings("执行过程")).font(.subheadline.weight(.semibold))
            Spacer(minLength: 0)
            Group {
                if presentation.duration != nil || liveElapsed != nil || elapsedOverride?.text != nil {
                    ProcessElapsedLabel(duration: presentation.duration, languageCode: languageCode,
                                        override: elapsedOverride, liveElapsed: liveElapsed,
                                        prefix: languageCode.hasPrefix("zh") ? "已工作 " : "Working for ")
                } else {
                    Text(verbatim: presentation.activityLabel(phases: phases, languageCode: languageCode))
                }
            }
            .font(.footnote.monospacedDigit())
            .foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var activity: some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            // The native ring draws a CGColor, so resolve the local appearance
            // before crossing into AppKit/UIKit.
            TaskActivityIndicator(activity: .processing, isActive: elapsedOverride?.isActive ?? isActive,
                                  runningColor: colorScheme == .dark ? .white : .black)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] - 1 }
                .accessibilityHidden(true)
            Text(verbatim: presentation.activityLabel(phases: phases, languageCode: languageCode))
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                .fixedSize(horizontal: false, vertical: true)
            if presentation.count > 0 {
                ProcessElapsedLabel(duration: presentation.duration, languageCode: languageCode,
                                    override: elapsedOverride, liveElapsed: liveElapsed)
                    .font(.system(size: summarySize)).monospacedDigit().foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .font(.system(size: activitySize))
        .frame(minHeight: 22, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: compact && layout == .tools ? 0 : 4) {
            if let toolLabel, toolLabel.isStatusOnly {
                ExecutionPhaseButton(toolLabel, expanded: false, indicatorActive: elapsedOverride?.isActive ?? isActive)
            } else if let toolLabel, let toggle {
                ExecutionPhaseButton(toolLabel, expanded: expanded, compact: compact,
                    indicatorActive: elapsedOverride?.isActive ?? isActive, action: toggle)
                    .accessibilityHint(expanded ? strings("收起执行详情") : strings("展开执行详情"))
                    .accessibilityIdentifier("chat.timeline.process-disclosure")
            } else if layout == .elapsed && presentation.state == .running {
                if compact {
                    liveHeader
                } else if presentation.duration != nil || liveElapsed != nil || elapsedOverride?.text != nil {
                    ProcessElapsedLabel(duration: presentation.duration, languageCode: languageCode,
                                        override: elapsedOverride, liveElapsed: liveElapsed,
                                        prefix: languageCode.hasPrefix("zh") ? "已工作 " : "Working for ")
                        .font(.system(size: summarySize)).monospacedDigit()
                        .foregroundStyle(.secondary)
                        .frame(minHeight: 22, alignment: .leading)
                } else {
                    activity
                }
            } else if let summary = history {
                if let toggle {
                    ConversationDisclosureButton(expanded: expanded, action: toggle) {
                        header(summary.title, metrics: summary.metrics)
                    }
                    .accessibilityHint(expanded ? strings("收起执行详情") : strings("展开执行详情"))
                    .accessibilityIdentifier("chat.timeline.process-disclosure")
                } else {
                    header(summary.title).accessibilityElement(children: .combine)
                }
            }
            if presentation.state == .failed || presentation.state == .cancelled,
               let reason = failureDetail, !reason.isEmpty, !expanded || presentation.count > 0 {
                Text(verbatim: reason)
                    .font(.system(size: activitySize))
                    .lineLimit(expanded || toggle == nil ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            if layout == .turn && presentation.state == .running { activity }
            #if os(macOS)
            Group {
                if expanded {
                    details().transition(.asymmetric(insertion: .opacity, removal: .identity))
                }
            }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.10), value: expanded)
            #else
            if expanded {
                details()
            }
            #endif
            if compact && expanded && layout == .turn {
                Divider().padding(.top, 4).accessibilityHidden(true)
            }
        }
        .padding(.vertical, !compact && layout != .tools ? 3 : 0)
    }
}

private struct ProcessElapsedLabel: View {
    let duration: String?
    let languageCode: String
    let override: ProcessElapsedTime?
    let liveElapsed: ((Date) -> String)?
    var prefix = "· "
    @State private var visible = false

    var body: some View {
        if let liveElapsed {
            TimelineView(.animation(minimumInterval: ConversationProcessPresentation.elapsedRefreshInterval,
                                    paused: !visible)) { context in
                Text(verbatim: prefix + liveElapsed(context.date))
            }
            .onAppear { visible = true }
            .onDisappear { visible = false }
        } else if let value = override?.text ?? duration.map({ ConversationProcessPresentation.elapsedLabel($0, languageCode: languageCode) }) {
            Text(verbatim: prefix + value)
        }
    }
}

private struct ProcessDisclosureChevron: View {
    let expanded: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Image(systemName: expanded ? "chevron.down" : "chevron.right")
            #if os(macOS)
            // Preserve each symbol's native layout. Only the outer rotation
            // interpolates, starting from the previous symbol's direction.
            .rotationEffect(.degrees(expanded ? -90 : 0))
            .animation(reduceMotion ? nil : .easeOut(duration: 0.14)) { symbol in
                symbol.rotationEffect(.degrees(expanded ? 90 : 0))
            }
            #endif
    }
}

public struct ExecutionPhaseButton: View {
    @Environment(\.colorScheme) private var colorScheme
    @ScaledMetric(relativeTo: .callout) private var fontSize: CGFloat = 13
    let label: ExecutionToolLabel
    let expanded: Bool
    let compact: Bool
    let indicatorActive: Bool?
    let action: (() -> Void)?

    // Only headers own an indicator, even while paused. Details keep their action icon and live text.
    public init(_ label: ExecutionToolLabel, expanded: Bool, compact: Bool = false,
                indicatorActive: Bool? = nil, action: (() -> Void)? = nil) {
        self.label = label
        self.expanded = expanded
        self.compact = compact
        self.indicatorActive = indicatorActive
        self.action = action
    }

    #if os(macOS)
    @State private var hovered = false
    @FocusState private var focused: Bool
    #endif

    public var body: some View {
        if label.isStatusOnly {
            HStack(spacing: 7) {
                leadingIcon.frame(width: 15)
                Text(verbatim: [label.title, label.stateLabel, label.duration].compactMap { $0 }.joined(separator: " · "))
                    .monospacedDigit().fixedSize(horizontal: false, vertical: true)
            }
            .font(.system(size: fontSize))
            .foregroundStyle(label.failed ? Color.red : .secondary)
            .frame(minHeight: 26, alignment: .leading)
            .accessibilityElement(children: .combine)
        } else if let action, compact, label.isAction {
            // A single call opens its sheet directly. It has no expanded state.
            Button(action: action) { compactLabel }
                .buttonStyle(.corptieContainer)
                .accessibilityHint(Text("展开执行详情", bundle: .module))
        } else if let action, label.isAction {
            Button(action: action) {
                HStack(spacing: 7) {
                    leadingIcon.frame(width: 15)
                    if !label.title.isEmpty {
                        Text(verbatim: label.title).layoutPriority(1)
                    }
                    if let target = label.preview {
                        Text(verbatim: target)
                            .font(.system(size: fontSize, design: .monospaced))
                            .foregroundStyle(Color.primary.opacity(0.82))
                            .truncationMode(.tail)
                    }
                    if let status = label.stateLabel, !label.running || indicatorActive == nil {
                        Text(verbatim: status).font(.caption).layoutPriority(1)
                    }
                    Spacer(minLength: 0)
                    #if os(macOS)
                    if expanded || hovered || focused {
                        let metrics = [label.duration, expanded ? label.exitStatus : nil].compactMap { $0 }
                        if !metrics.isEmpty {
                            Text(verbatim: metrics.joined(separator: " · ")).font(.caption).monospacedDigit()
                        }
                        chevron
                    }
                    #endif
                }
                .lineLimit(1)
                .font(.system(size: fontSize))
                .foregroundStyle(label.failed ? Color.red : .secondary)
                #if os(iOS)
                .frame(minHeight: indicatorActive == nil ? 32 : 44)
                #else
                .padding(.horizontal, 5)
                .frame(minHeight: 26)
                #endif
                .contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            #if os(macOS)
            .onHover { hovered = $0 }
            .focused($focused)
            .accessibilityValue(Text(expanded ? "已展开" : "已收起", bundle: .module))
            #else
            .accessibilityHint(Text("展开执行详情", bundle: .module))
            #endif
        } else if let action {
            ConversationDisclosureButton(expanded: expanded, action: action) {
                if compact {
                    compactLabel
                } else {
                    disclosureLabel
                        .font(.system(size: fontSize))
                        .foregroundStyle(label.failed ? Color.red : .secondary)
                        #if os(iOS)
                        .frame(minHeight: 44, alignment: .leading)
                        #else
                        .frame(minHeight: 26, alignment: .leading)
                        #endif
                        .contentShape(Rectangle())
                }
            }
        }
    }

    private var disclosureLabel: some View {
        HStack(spacing: compact ? 5 : 6) {
            leadingIcon
            if !label.title.isEmpty {
                Text(verbatim: label.title)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
            }
            if let preview = label.preview {
                Text(verbatim: preview)
                    .font(.system(size: fontSize - 1, design: label.failed ? .default : .monospaced))
                    .lineLimit(1)
            }
            if let status = label.stateLabel, !label.running {
                Text(verbatim: status).layoutPriority(1)
            }
            chevron
        }
    }

    private var compactLabel: some View {
        disclosureLabel
            .font(.caption.weight(.medium).monospacedDigit())
            .foregroundStyle(label.failed ? Color.red : Color.primary.opacity(expanded ? 0.9 : 0.68))
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .frame(minHeight: 25)
            .background {
                let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
                shape.fill(Color.primary.opacity(expanded ? 0.10 : 0.05))
                shape.strokeBorder(Color.primary.opacity(0.07), lineWidth: 0.5)
            }
            .padding(.bottom, 4)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
    }

    @ViewBuilder private var leadingIcon: some View {
        if label.running, let indicatorActive {
            TaskActivityIndicator(activity: .processing, isActive: indicatorActive,
                                  runningColor: colorScheme == .dark ? .white : .black)
                .accessibilityHidden(true)
        } else {
            Image(systemName: label.symbol).accessibilityHidden(true)
        }
    }

    private var chevron: some View {
        ProcessDisclosureChevron(expanded: expanded)
            .font(.system(size: fontSize - 2, weight: .medium))
            .accessibilityHidden(true)
    }
}

/// Scroll state outlives a recycled cell, without invalidating the timeline on each scroll.
@MainActor public final class ExecutionListPositions {
    fileprivate var firstVisible: [String: Int] = [:]
    public init() {}
}

public struct ExecutionSelection: Identifiable {
    public let step: ConversationExecutionStep
    public let ordinal: Int
    public let count: Int
    public var id: String { step.id }
    public init(step: ConversationExecutionStep, ordinal: Int = 1, count: Int = 1) {
        self.step = step
        self.ordinal = ordinal
        self.count = count
    }
}

private struct CompactExecutionRun: View {
    let steps: ArraySlice<ConversationExecutionStep>
    let live: Bool
    let language: String
    let limit: CGFloat
    let positions: ExecutionListPositions?
    let inspect: (ExecutionSelection) -> Void
    @ScaledMetric(relativeTo: .callout) private var height: CGFloat = 32
    @State private var top: Int?

    var body: some View {
        let rowHeight = max(height, 32)
        let key = steps[steps.startIndex].id
        let total = CGFloat(steps.count) * rowHeight
        Group {
            if total <= limit {
                VStack(spacing: 0) { rows(rowHeight) }
            } else {
                ScrollViewReader { reader in
                    ScrollView {
                        LazyVStack(spacing: 0) { rows(rowHeight) }
                            .scrollTargetLayout()
                    }
                    .frame(height: limit)
                    .scrollPosition(id: $top, anchor: .top)
                    .scrollBounceBehavior(.basedOnSize)
                    .onAppear {
                        if let saved = positions?.firstVisible[key], saved >= 0, saved < steps.count {
                            top = steps.startIndex + saved
                        } else if live && steps.last?.state == .running {
                            reader.scrollTo(steps.endIndex - 1, anchor: .bottom)
                        }
                    }
                    .onChange(of: steps.endIndex) { old, end in
                        guard live, end > old, let top, CGFloat(old - top) * rowHeight <= limit + 24 else { return }
                        reader.scrollTo(end - 1, anchor: .bottom)
                    }
                    .onDisappear { if let top { positions?.firstVisible[key] = top - steps.startIndex } }
                }
            }
        }
        .padding(.horizontal, 10)
        .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func rows(_ rowHeight: CGFloat) -> some View {
        ForEach(steps.indices, id: \.self) { index in
            let step = steps[index]
            let ordinal = index - steps.startIndex + 1
            ExecutionPhaseButton(.init(action: step, live: live, language: language, ordinal: ordinal), expanded: false) {
                inspect(ExecutionSelection(step: step, ordinal: ordinal, count: steps.count))
            }
            .frame(height: rowHeight)
        }
    }
}

/// The same leading axis is used by individual live cells and by the archived
/// disclosure. The guide is decorative and never participates in sizing.
public struct ProcessTimelineGuide: View {
    public nonisolated static let indent: CGFloat = 24
    public enum Segment: Sendable { case header, through, throughNote, lastNote, note, archive }
    private let segment: Segment
    @ScaledMetric(relativeTo: .body) private var markerCenter: CGFloat = 10

    public init(_ segment: Segment) { self.segment = segment }

    public var body: some View {
        let wire = Rectangle().fill(Color.secondary.opacity(0.28)).frame(width: 1)
        ZStack(alignment: .top) {
            switch segment {
            case .header: wire.frame(height: 12).frame(maxHeight: .infinity, alignment: .bottom)
            case .through, .throughNote: wire
            case .lastNote: wire.frame(height: markerCenter)
            case .archive: wire.padding(.top, -12).padding(.bottom, -markerCenter)
            case .note: EmptyView()
            }
            if segment == .note || segment == .lastNote || segment == .throughNote {
                Circle().fill(Color.secondary).frame(width: 6, height: 6)
                    .offset(y: markerCenter - 3)
            }
        }
        .frame(width: 18, alignment: .top)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// The conversation owns expansion state so recycling a cell preserves user choices.
public struct ExecutionPhaseList<StepContent: View>: View {
    private let steps: [ConversationExecutionStep]
    private let phases: [ExecutionPhase]
    private let layout: ConversationProcessLayout
    private let live: Bool
    private let phaseState: ExecutionPhaseDisclosure?
    private let languageCode: String
    private let failureDetail: String?
    private let changePhases: (ExecutionPhaseDisclosure) -> Void
    private let inspect: ((ExecutionSelection) -> Void)?
    private let positions: ExecutionListPositions?
    private let listHeight: CGFloat
    private let stepContent: (ConversationExecutionStep) -> StepContent

    public init(steps: [ConversationExecutionStep], phases: [ExecutionPhase],
                layout: ConversationProcessLayout, live: Bool,
                phaseState: ExecutionPhaseDisclosure?, languageCode: String, failureDetail: String?,
                changePhases: @escaping (ExecutionPhaseDisclosure) -> Void,
                listHeight: CGFloat = 288, positions: ExecutionListPositions? = nil,
                inspect: ((ExecutionSelection) -> Void)? = nil,
                @ViewBuilder stepContent: @escaping (ConversationExecutionStep) -> StepContent) {
        self.steps = steps
        self.phases = phases
        self.layout = layout
        self.live = live
        self.phaseState = phaseState
        self.languageCode = languageCode
        self.failureDetail = failureDetail
        self.changePhases = changePhases
        self.inspect = inspect
        self.positions = positions
        self.listHeight = listHeight
        self.stepContent = stepContent
    }

    public var body: some View {
        // The outer timeline needs the intrinsic height of each section. Only
        // the bounded list of calls inside a section uses lazy layout.
        VStack(alignment: .leading, spacing: 0) {
            if steps.isEmpty, let failureDetail { Text(failureDetail).textSelection(.enabled) }
            let state = phaseState ?? ExecutionPhaseDisclosure(phases: phases)
            let sections = ExecutionPhaseSections(steps: steps, phases: phases, layout: layout,
                disclosure: state, live: live, language: languageCode, compact: inspect != nil)
            if inspect != nil, layout == .turn, let last = sections.lastIndex(where: { section in
                section.visibleSteps.first.map { steps[$0].isCommentary } == true
            }) {
                // One connector spans the rows preceding the last note. It follows
                // text wrapping and disclosure heights without tracking row frames.
                VStack(alignment: .leading, spacing: 0) {
                    rows(sections[..<last], state: state)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(alignment: .leading) {
                    ProcessTimelineGuide(.archive)
                }
                rows(sections[last...], state: state)
            } else {
                rows(sections[...], state: state)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func rows(_ sections: Slice<ExecutionPhaseSections>, state: ExecutionPhaseDisclosure) -> some View {
        ForEach(sections) { section in
            if let inspect, let range = section.members {
                if let label = section.label {
                    ExecutionPhaseButton(label, expanded: false, compact: true, indicatorActive: live) {
                        inspect(ExecutionSelection(step: steps[range.lowerBound]))
                    }
                } else {
                    CompactExecutionRun(steps: steps[range], live: live, language: languageCode,
                                        limit: listHeight, positions: positions, inspect: inspect)
                        .padding(.bottom, layout == .turn ? 12 : 0)
                }
            } else if let label = section.label {
                ExecutionPhaseButton(label, expanded: section.expanded, compact: inspect != nil) {
                    var updated = state
                    section.toggle(in: &updated)
                    changePhases(updated)
                }
                .padding(.leading, section.nested && (label.isAction || layout == .turn) ? 16 : 0)
            }
            ForEach(steps[section.visibleSteps]) { step in
                if inspect != nil, layout == .turn, step.isCommentary {
                    let next = section.visibleSteps.upperBound
                    stepContent(step)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.bottom, next < steps.count && steps[next].isCommentary ? 12 : 0)
                        .overlay(alignment: .topLeading) {
                            ProcessTimelineGuide(.note).offset(x: -ProcessTimelineGuide.indent)
                        }
                } else {
                    stepContent(step)
                }
            }
        }
        .padding(.leading, inspect != nil && layout == .turn ? ProcessTimelineGuide.indent : 0)
    }
}
