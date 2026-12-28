import SwiftUI
import CorptieConversation

enum PadSessionSwipeAction: String {
    case read, rename, archive, restore, delete

    var title: LocalizedStringKey {
        switch self {
        case .read: "标为已读"
        case .rename: "重命名"
        case .archive: "归档"
        case .restore: "恢复"
        case .delete: "删除"
        }
    }

    var symbol: String {
        switch self {
        case .read: "envelope.open.fill"
        case .rename: "pencil"
        case .archive: "archivebox.fill"
        case .restore: "arrow.uturn.backward"
        case .delete: "trash.fill"
        }
    }

    var color: Color {
        switch self {
        case .read, .restore: .blue
        case .rename: .indigo
        case .archive: .gray
        case .delete: .red
        }
    }

    var allowsFullSwipe: Bool { self == .read || self == .archive || self == .restore }
}

struct PadSessionSwipeOptions: Equatable {
    enum Kind { case chat, task, archivedTask, conflict }
    let kind: Kind
    let unread: Bool

    // Outermost first. A destructive action is always an explicit tap.
    func actions(leading: Bool) -> [PadSessionSwipeAction] {
        if leading {
            if kind == .conflict { return [] }
            return unread ? [.read, .rename] : [.rename]
        }
        switch kind {
        case .chat, .conflict: return [.delete]
        case .task: return [.archive, .delete]
        case .archivedTask: return [.restore, .delete]
        }
    }
}

/// Only the moving row tracks translation. The list stores just its identity.
struct PadSessionSwipeMotion {
    static let slot: CGFloat = 60
    static let inset: CGFloat = 8
    private(set) var offset: CGFloat = 0
    private(set) var origin: CGFloat?
    private(set) var armed = false

    static func width(_ count: Int) -> CGFloat { 2 * inset + CGFloat(count) * slot }

    mutating func drag(_ translation: CGFloat, options: PadSessionSwipeOptions) {
        let start = origin ?? offset
        origin = start
        // Reversing an open row dismisses it without arming the other edge.
        let position = start > 0 ? max(0, start + translation)
            : start < 0 ? min(0, start + translation) : translation
        let actions = options.actions(leading: position > 0)
        guard !actions.isEmpty else {
            offset = 0
            armed = false
            return
        }
        let canCommit = actions.first?.allowsFullSwipe == true
        let limit = Self.width(actions.count) + (canCommit ? Self.slot : 0)
        let distance = abs(position)
        armed = canCommit && distance >= limit - (armed ? 12 : 0)
        let excess = max(0, distance - limit)
        let travel = min(limit, distance) + 24 * excess / (excess + 48)
        offset = position > 0 ? travel : -travel
    }

    func release(velocity: CGFloat, options: PadSessionSwipeOptions) -> (offset: CGFloat, action: PadSessionSwipeAction?) {
        let sign: CGFloat = offset > 0 ? 1 : -1
        let actions = options.actions(leading: offset > 0)
        let outward = velocity * sign
        if armed, outward >= -220, let action = actions.first, action.allowsFullSwipe {
            return (0, action)
        }
        let width = Self.width(actions.count)
        let open = abs(outward) > 220 ? outward > 0 : abs(offset) >= width / 2
        return (offset != 0 && open ? sign * width : 0, nil)
    }

    mutating func settle(at target: CGFloat) {
        offset = target
        origin = nil
        armed = false
    }
}

struct PadSessionSwipeButtons: View {
    let options: PadSessionSwipeOptions
    let leading: Bool
    let distance: CGFloat
    let armed: Bool
    let perform: (PadSessionSwipeAction) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let actions = options.actions(leading: leading)
        let slot = PadSessionSwipeMotion.slot
        let inset = PadSessionSwipeMotion.inset
        HStack(spacing: 0) {
            ForEach(actions.indices, id: \.self) { position in
                let index = leading ? position : actions.count - 1 - position
                let action = actions[index]
                let progress = min(1, max(0, (distance - inset - CGFloat(index) * slot) / slot))
                let primary = index == 0
                Button { perform(action) } label: {
                    VStack(spacing: 3) {
                        Circle().fill(action.color)
                            .overlay {
                                Image(systemName: action.symbol)
                                    .resizable().scaledToFit()
                                    .fontWeight(.medium)
                                    .foregroundStyle(.white)
                                    .scaleEffect(0.5)
                            }
                            .frame(maxWidth: 40, maxHeight: 40)
                            .scaleEffect(armed && primary && !reduceMotion ? 1.1 : 1)
                        Text(action.title).font(.caption2).lineLimit(1).minimumScaleFactor(0.75)
                            .foregroundStyle(.secondary)
                            .layoutPriority(1)
                    }
                    // Leave room for the circle to grow on a full swipe without scaling the caption.
                    .padding(.vertical, 4)
                    .frame(width: slot)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .accessibilityLabel(Text(action.title))
                .accessibilityIdentifier("session-swipe-\(action.rawValue)")
                .opacity(armed && !primary ? 0 : progress)
                .scaleEffect(reduceMotion ? 1 : 0.65 + 0.35 * progress)
                .offset(x: armed && primary ? (leading ? 1 : -1) * (distance / 2 - inset - slot / 2) : 0)
                .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: armed)
            }
        }
        .padding(.horizontal, inset)
        .fixedSize(horizontal: true, vertical: false)
        .frame(width: distance, alignment: leading ? .leading : .trailing)
        .clipped()
    }
}

#if os(iOS)
/// A distinct type lets the workbench's page pan defer to row actions.
final class PadSessionRowPan: UIPanGestureRecognizer {
    var allowsRightSwipe = true
}

private struct SessionPan: UIGestureRecognizerRepresentable {
    let enabled: Bool
    let allowsRightSwipe: Bool
    let handle: (PadSessionRowPan) -> Void

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> PadSessionRowPan {
        let pan = PadSessionRowPan()
        pan.maximumNumberOfTouches = 1
        pan.isEnabled = enabled
        pan.allowsRightSwipe = allowsRightSwipe
        pan.delegate = context.coordinator
        return pan
    }

    func updateUIGestureRecognizer(_ pan: PadSessionRowPan, context: Context) {
        if pan.isEnabled != enabled { pan.isEnabled = enabled }
        pan.allowsRightSwipe = allowsRightSwipe
    }

    func handleUIGestureRecognizerAction(_ pan: PadSessionRowPan, context: Context) {
        handle(pan)
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard let pan = recognizer as? PadSessionRowPan else { return false }
            let velocity = pan.velocity(in: nil)
            return (pan.allowsRightSwipe || velocity.x < 0) && PadConversationSwipePolicy.isHorizontal(x: velocity.x, y: velocity.y)
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer,
                               shouldRequireFailureOf other: UIGestureRecognizer) -> Bool {
            other is UIScreenEdgePanGestureRecognizer
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer,
                               shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            guard let scroll = other.view as? UIScrollView else { return false }
            return other === scroll.panGestureRecognizer
        }
    }
}

struct PadSessionSwipe: ViewModifier {
    let sessionID: String
    let options: PadSessionSwipeOptions
    @Binding var activeID: String?
    let enabled: Bool
    let perform: (PadSessionSwipeAction) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var motion = PadSessionSwipeMotion()
    @State private var leading: Bool?

    func body(content: Content) -> some View {
        if UIDevice.current.userInterfaceIdiom == .phone {
            phoneRow(content)
        } else {
            content
        }
    }

    private func phoneRow(_ content: Content) -> some View {
        content
            .accessibilityActions {
                if enabled && leading == nil {
                    ForEach(options.actions(leading: true) + options.actions(leading: false), id: \.self) { action in
                        Button(action.title) { perform(action) }.buttonStyle(.corptieInline)
                    }
                }
            }
            .offset(x: motion.offset)
            .overlay {
                if leading != nil {
                    Color.clear.contentShape(Rectangle()).onTapGesture { settle(at: 0) }
                        .accessibilityHidden(true)
                }
            }
            .overlay(alignment: leading == true ? .leading : .trailing) {
                if let leading {
                    PadSessionSwipeButtons(options: options, leading: leading, distance: abs(motion.offset),
                                           armed: motion.armed) { action in
                        guard enabled, motion.origin == nil, motion.offset != 0 else { return }
                        settle(at: 0)
                        perform(action)
                    }
                    .allowsHitTesting(motion.origin == nil && motion.offset != 0)
                }
            }
            .clipped()
            .contentShape(Rectangle())
            .gesture(SessionPan(enabled: enabled, allowsRightSwipe: options.kind != .conflict || motion.offset < 0,
                                handle: handlePan))
            .sensoryFeedback(.selection, trigger: motion.armed) { _, armed in armed }
            .onChange(of: activeID) { _, id in
                if id != sessionID, motion.origin != nil || motion.offset != 0 { settle(at: 0) }
            }
            .onChange(of: enabled) { _, allowed in
                if !allowed, activeID == sessionID { reset() }
            }
            .onChange(of: options) { _, _ in
                if activeID == sessionID { reset() }
            }
            .onDisappear { if leading != nil || activeID == sessionID { reset() } }
    }

    private func handlePan(_ pan: PadSessionRowPan) {
        guard enabled else { return }
        switch pan.state {
        case .began:
            activeID = sessionID
            fallthrough
        case .changed, .ended:
            guard activeID == sessionID else { return }
            motion.drag(pan.translation(in: nil).x, options: options)
            if motion.offset != 0 { leading = motion.offset > 0 }
            if pan.state == .ended {
                let speed = pan.velocity(in: nil).x
                let result = motion.release(velocity: speed, options: options)
                settle(at: result.offset, velocity: speed)
                if let action = result.action { perform(action) }
            }
        case .cancelled, .failed:
            settle(at: 0)
        default: break
        }
    }

    private func settle(at target: CGFloat, velocity: CGFloat = 0) {
        if target == 0, activeID == sessionID { activeID = nil }
        let travel = target - motion.offset
        let speed = abs(travel) < 1 ? 0 : min(10, max(0, velocity / travel))
        let spring = Animation.interpolatingSpring(duration: 0.32, bounce: 0.08, initialVelocity: speed)
        withAnimation(reduceMotion ? nil : spring, completionCriteria: .removed) {
            motion.settle(at: target)
        } completion: {
            if motion.offset == 0, motion.origin == nil { leading = nil }
        }
    }

    private func reset() {
        if activeID == sessionID { activeID = nil }
        motion.settle(at: 0)
        leading = nil
    }
}
#endif
