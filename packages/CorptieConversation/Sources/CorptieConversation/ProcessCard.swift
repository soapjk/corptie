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

public struct ProcessCard<Details: View>: View {
    @Environment(\.conversationStrings) private var strings
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .caption) private var summarySize: CGFloat = 12
    @ScaledMetric(relativeTo: .body) private var activitySize: CGFloat = 13

    private let presentation: ConversationProcessPresentation
    private let layout: ConversationProcessLayout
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
                layout: ConversationProcessLayout = .turn, steps: [ConversationExecutionStep] = [],
                failureDetail: String? = nil, elapsedOverride: ProcessElapsedTime? = nil,
                liveElapsed: ((Date) -> String)? = nil, isActive: Bool = true,
                expanded: Bool, progressLabel: String? = nil, toggle: (() -> Void)?,
                @ViewBuilder details: @escaping () -> Details) {
        self.presentation = presentation
        self.layout = layout
        self.toolLabel = layout == .tools
            ? ExecutionToolLabel(steps[...], live: presentation.state == .running, language: languageCode) : nil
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
        #if os(iOS)
        toggle == nil ? 24 : 44
        #else
        22
        #endif
    }

    private func header(_ summary: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: symbol)
                .foregroundStyle(presentation.state == .failed ? Color.red : .secondary)
                .accessibilityHidden(true)
            Text(verbatim: summary)
                .lineLimit(nil)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .layoutPriority(1)
            if let progressLabel {
                Text(verbatim: progressLabel).lineLimit(1)
            }
            if toggle != nil {
                ProcessDisclosureChevron(expanded: expanded)
                    .font(.system(size: summarySize - 2, weight: .medium))
                    .accessibilityHidden(true)
            }
        }
        .font(.system(size: summarySize)).monospacedDigit()
        .foregroundStyle(.secondary)
        .frame(minHeight: disclosureHeight, alignment: .leading)
        .contentShape(Rectangle())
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
        VStack(alignment: .leading, spacing: 4) {
            if let toolLabel, let toggle {
                ExecutionPhaseButton(toolLabel, expanded: expanded,
                    indicatorActive: elapsedOverride?.isActive ?? isActive, action: toggle)
                    .accessibilityHint(expanded ? strings("收起执行详情") : strings("展开执行详情"))
                    .accessibilityIdentifier("chat.timeline.process-disclosure")
            } else if layout == .elapsed && presentation.state == .running {
                if presentation.duration != nil || liveElapsed != nil || elapsedOverride?.text != nil {
                    ProcessElapsedLabel(duration: presentation.duration, languageCode: languageCode,
                                        override: elapsedOverride, liveElapsed: liveElapsed,
                                        prefix: languageCode.hasPrefix("zh") ? "已工作 " : "Working for ")
                        .font(.system(size: summarySize)).monospacedDigit()
                        .foregroundStyle(.secondary)
                        .frame(minHeight: 22, alignment: .leading)
                } else {
                    activity
                }
            } else if let summary = presentation.historyLabel(phases: phases, languageCode: languageCode) {
                if let toggle {
                    ConversationDisclosureButton(expanded: expanded, action: toggle) {
                        header(summary)
                    }
                    .accessibilityHint(expanded ? strings("收起执行详情") : strings("展开执行详情"))
                    .accessibilityIdentifier("chat.timeline.process-disclosure")
                } else {
                    header(summary).accessibilityElement(children: .combine)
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
            if expanded { details() }
            #endif
        }
        .padding(.vertical, 3)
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
    let indicatorActive: Bool?
    let action: () -> Void

    // Only headers own an indicator, even while paused. Details keep their action icon and live text.
    public init(_ label: ExecutionToolLabel, expanded: Bool, indicatorActive: Bool? = nil, action: @escaping () -> Void) {
        self.label = label
        self.expanded = expanded
        self.indicatorActive = indicatorActive
        self.action = action
    }

    public var body: some View {
        ConversationDisclosureButton(expanded: expanded, action: action) {
            HStack(spacing: 6) {
                if label.running, let indicatorActive {
                    TaskActivityIndicator(activity: .processing, isActive: indicatorActive,
                                          runningColor: colorScheme == .dark ? .white : .black)
                        .accessibilityHidden(true)
                } else {
                    Image(systemName: label.symbol).accessibilityHidden(true)
                }
                Text(verbatim: label.title)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                if let preview = label.preview {
                    Text(verbatim: preview)
                        .font(.system(size: fontSize - 1, design: label.failed ? .default : .monospaced))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                ProcessDisclosureChevron(expanded: expanded)
                    .font(.system(size: fontSize - 3, weight: .medium))
                    .accessibilityHidden(true)
            }
            .font(.system(size: fontSize))
            .foregroundStyle(label.failed ? Color.red : .secondary)
            #if os(iOS)
            .frame(minHeight: 44, alignment: .leading)
            #else
            .frame(minHeight: 22, alignment: .leading)
            #endif
            .contentShape(Rectangle())
        }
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
    private let stepContent: (ConversationExecutionStep) -> StepContent

    public init(steps: [ConversationExecutionStep], phases: [ExecutionPhase],
                layout: ConversationProcessLayout, live: Bool,
                phaseState: ExecutionPhaseDisclosure?, languageCode: String, failureDetail: String?,
                changePhases: @escaping (ExecutionPhaseDisclosure) -> Void,
                @ViewBuilder stepContent: @escaping (ConversationExecutionStep) -> StepContent) {
        self.steps = steps
        self.phases = phases
        self.layout = layout
        self.live = live
        self.phaseState = phaseState
        self.languageCode = languageCode
        self.failureDetail = failureDetail
        self.changePhases = changePhases
        self.stepContent = stepContent
    }

    public var body: some View {
        // Phase buttons include their touch area, and step cards have their own vertical insets.
        LazyVStack(alignment: .leading, spacing: 0) {
            if steps.isEmpty, let failureDetail { Text(failureDetail).textSelection(.enabled) }
            let state = phaseState ?? ExecutionPhaseDisclosure(phases: phases)
            ForEach(ExecutionPhaseSections(steps: steps, phases: phases, layout: layout,
                                           disclosure: state, live: live, language: languageCode)) { section in
                if let label = section.label {
                    ExecutionPhaseButton(label, expanded: section.expanded) {
                        var updated = state
                        section.toggle(in: &updated)
                        changePhases(updated)
                    }
                    .padding(.leading, section.nested ? 16 : 0)
                }
                ForEach(steps[section.visibleSteps]) { step in
                    stepContent(step)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
