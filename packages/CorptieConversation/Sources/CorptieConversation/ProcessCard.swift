import SwiftUI
import Observation
import CorptieClientCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Shared process-card chrome. Platforms supply the selectable detail text leaf.
@MainActor @Observable
public final class ProcessCardSummary {
    public var text: String?
    public init(text: String? = nil) { self.text = text }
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .caption) private var summarySize: CGFloat = 12
    @ScaledMetric(relativeTo: .caption) private var secondarySize: CGFloat = 12
    @ScaledMetric(relativeTo: .caption) private var progressSize: CGFloat = 12
    @ScaledMetric(relativeTo: .caption) private var headerHeight: CGFloat = 22
    private let summary: String
    private let summaryOverride: ProcessCardSummary?
    private let liveSummary: ((Date) -> String)?
    private let secondary: String?
    private let symbol: String
    private let tint: Color
    private let expanded: Bool
    private let progress: Double?
    private let progressLabel: String?
    private let toggle: (() -> Void)?
    private let details: () -> Details

    private var surfaceColor: Color {
        #if os(macOS)
        Color(nsColor: .controlBackgroundColor)
        #else
        Color(uiColor: .secondarySystemBackground)
        #endif
    }

    public init(summary: String, summaryOverride: ProcessCardSummary? = nil,
                liveSummary: ((Date) -> String)? = nil, secondary: String? = nil,
                symbol: String, tint: Color, expanded: Bool,
                progress: Double? = nil, progressLabel: String? = nil,
                toggle: (() -> Void)?, @ViewBuilder details: @escaping () -> Details) {
        self.summary = summary; self.secondary = secondary
        self.summaryOverride = summaryOverride; self.liveSummary = liveSummary
        self.symbol = symbol; self.tint = tint
        self.expanded = expanded && toggle != nil; self.progress = progress; self.progressLabel = progressLabel
        self.toggle = toggle; self.details = details
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                Image(systemName: symbol).foregroundStyle(tint)
                ProcessCardSummaryLabel(summary: summary, override: summaryOverride, liveSummary: liveSummary)
                    .font(.system(size: summarySize, weight: .medium)).monospacedDigit()
                    .foregroundStyle(.primary)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
                if let progressLabel {
                    Text(progressLabel).font(.system(size: progressSize, weight: .semibold))
                        .foregroundStyle(tint)
                        .lineLimit(1)
                }
                if toggle != nil {
                    ProcessDisclosureChevron(expanded: expanded)
                        .font(.system(size: progressSize, weight: .medium)).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, minHeight: headerHeight, alignment: .leading)
            if let secondary, !secondary.isEmpty {
                Text(secondary).font(.system(size: secondarySize))
                    .foregroundStyle(.secondary)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                    .padding(.leading, 20)
            }
        }
        .contentShape(Rectangle())
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let toggle {
                ConversationDisclosureButton(expanded: expanded, action: toggle) {
                    header
                }
                .accessibilityLabel([summary, progressLabel, secondary].compactMap { $0 }.joined(separator: "，"))
                .accessibilityHint(expanded ? strings("收起执行详情") : strings("展开执行详情"))
                .accessibilityIdentifier("chat.timeline.process-disclosure")
            } else {
                header.accessibilityElement(children: .combine)
            }
            #if os(macOS)
            Group {
                if expanded {
                    details().transition(.asymmetric(insertion: .offset(y: -9).combined(with: .opacity),
                                                     removal: .identity))
                }
            }
            .animation(reduceMotion ? nil : .easeOut(duration: 0.22), value: expanded)
            #else
            if expanded { details() }
            #endif
        }
        .padding(.horizontal, 10)
        .padding(.top, expanded ? 3 : 4)
        .padding(.bottom, expanded ? 13 : 4)
        .modifier(ConversationContentSurface(cornerRadius: expanded ? 12 : 10,
            tint: tint, fallback: surfaceColor, tintOpacity: expanded ? 0.08 : 0.06, role: .process))
        .overlay(alignment: .bottomLeading) {
            if let progress {
                GeometryReader { geometry in
                    Capsule().fill(tint.opacity(0.12))
                        .overlay(alignment: .leading) {
                            Capsule().fill(tint)
                                .frame(width: geometry.size.width * min(1, max(0, progress)))
                        }
                }
                .frame(height: 2)
                .padding(.horizontal, 10)
                .padding(.bottom, 2)
                .accessibilityHidden(true)
            }
        }
    }
}

/// Only this text leaf observes elapsed-time changes.
private struct ProcessCardSummaryLabel: View {
    let summary: String
    let override: ProcessCardSummary?
    let liveSummary: ((Date) -> String)?

    var body: some View {
        Group {
            if let liveSummary {
                ProcessCardLiveSummaryLabel(summary: liveSummary)
            } else {
                Text(override?.text ?? summary)
            }
        }
    }
}

private struct ProcessCardLiveSummaryLabel: View {
    let summary: (Date) -> String
    @State private var visible = false

    var body: some View {
        TimelineView(.animation(minimumInterval: ConversationProcessPresentation.elapsedRefreshInterval,
                                paused: !visible)) { context in
            Text(summary(context.date))
        }
        .onAppear { visible = true }
        .onDisappear { visible = false }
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
            .animation(reduceMotion ? nil : .smooth(duration: 0.22)) { symbol in
                symbol.rotationEffect(.degrees(expanded ? 90 : 0))
            }
            #endif
    }
}

public struct ExecutionPhaseButton: View {
    let title: String
    let expanded: Bool
    let language: String
    let action: () -> Void
    public init(_ title: String, expanded: Bool, language: String, action: @escaping () -> Void) {
        self.title = title
        self.expanded = expanded
        self.language = language
        self.action = action
    }
    public var body: some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                ProcessDisclosureChevron(expanded: expanded)
                    .font(.caption).foregroundStyle(.secondary)
                Text(verbatim: title).font(.callout).multilineTextAlignment(.leading)
            }
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieRow)
        .accessibilityValue(language.hasPrefix("zh") ? (expanded ? "已展开" : "已收起") : (expanded ? "Expanded" : "Collapsed"))
    }
}


/// The conversation owns expansion state so recycling a cell preserves user choices.
public struct ExecutionPhaseList<StepContent: View>: View {
    private let steps: [ConversationExecutionStep]
    private let phases: [ExecutionPhase]
    private let phaseState: ExecutionPhaseDisclosure?
    private let languageCode: String
    private let failureDetail: String?
    private let changePhases: (ExecutionPhaseDisclosure) -> Void
    private let stepContent: (ConversationExecutionStep) -> StepContent

    public init(steps: [ConversationExecutionStep], phases: [ExecutionPhase],
                phaseState: ExecutionPhaseDisclosure?, languageCode: String, failureDetail: String?,
                changePhases: @escaping (ExecutionPhaseDisclosure) -> Void,
                @ViewBuilder stepContent: @escaping (ConversationExecutionStep) -> StepContent) {
        self.steps = steps
        self.phases = phases
        self.phaseState = phaseState
        self.languageCode = languageCode
        self.failureDetail = failureDetail
        self.changePhases = changePhases
        self.stepContent = stepContent
    }

    public var body: some View {
        LazyVStack(alignment: .leading, spacing: 10) {
            if steps.isEmpty, let failureDetail { Text(failureDetail).textSelection(.enabled) }
            let state = phaseState ?? ExecutionPhaseDisclosure(phases: phases)
            ForEach(ExecutionPhaseSections(steps: steps, phases: phases, disclosure: state, language: languageCode)) { section in
                ExecutionPhaseButton(section.title, expanded: section.expanded, language: languageCode) {
                    var updated = state
                    section.toggle(in: &updated)
                    changePhases(updated)
                }
                ForEach(steps[section.visibleSteps]) { step in
                    stepContent(step)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
