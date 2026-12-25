import SwiftUI
import UIKit
import Observation
import CorptieConversation

#if DEBUG
/// Test harness for StandardTimelineLayoutTests. The app uses PadNativeTimeline.
/// A reading bookmark is local to the viewport. Layout alone cannot opt into following.
struct PadStandardTimeline<Row: View, Composer: View>: View {
    let input: PadNativeTimeline<Row, Composer>
    let contentRevision: UInt64
    private var imageStore: PadMessageImageStore? { input.imageStore }
    @State private var position = ScrollPosition(idType: String.self)
    @State private var stackGeneration: UInt64 = 0
    @State private var policy = PadStandardTimelinePolicy()
    @State private var metrics = StandardTimelineMetrics()
    @State private var liveInsertion: (id: String, time: CFTimeInterval)?
    @State private var placed = false
    @State private var pendingRestore: PadTimelineReadingPosition?
    @State private var owner = UUID()
    @State private var reader = StandardTimelineReader()
    private let coordinate = "standard-timeline-viewport"

    var body: some View {
        GeometryReader { viewport in
            ScrollView(.vertical) {
                LazyVStack(spacing: PadTimelineLayoutMetrics.rowSpacing) {
                    ForEach(input.ids, id: \.self) { id in
                        input.row(id, max(1, viewport.size.width - 2 * PadTimelineLayoutMetrics.horizontalMargin))
                            .environment(\.padTailReader, id == input.ids.last ? reader : nil)
                            .environment(\.conversationLiveInsertionTime, liveInsertion.flatMap { $0.id == id ? $0.time : nil })
                            .frame(width: max(1, viewport.size.width - 2 * PadTimelineLayoutMetrics.horizontalMargin))
                            .background {
                                GeometryReader { geometry in
                                    Color.clear.preference(key: StandardTimelineFrames.self,
                                        value: [id: geometry.frame(in: .named(coordinate))])
                                }
                            }
                            // Keep spacing inside the scroll targets. An inset on the
                            // lazy stack itself is reapplied when it revises its estimate.
                            .padding(.top, id == input.ids.first ? PadTimelineLayoutMetrics.verticalPadding : 0)
                            .padding(.bottom, id == input.ids.last
                                ? max(PadTimelineLayoutMetrics.bottomMessageGap, input.bottomOverlayHeight) : 0)
                            .id(id)
                    }
                }
                .environment(\.padMessageRendering, PadMessageRendering(worker: reader.worker, motion: input.handle.motion) {
                    guard placed, !policy.interacting, pendingRestore == nil else { return }
                    if policy.followsLatest {
                        // A same-height replacement may publish after the last
                        // geometry notification. Sample the existing layout
                        // probe once even if the user never touches the screen.
                        reader.bodyDidChange()
                        return
                    }
                    pendingRestore = reader.bookmark ?? readingPosition()
                    if pendingRestore?.entryID == reader.tailID {
                        reader.captureTextAnchor()
                    }
                })
                .scrollTargetLayout()
                .id(stackGeneration)
                .frame(width: viewport.size.width)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                    reader.naturalHeight = height
                    settleReadingExtent()
                }
                .frame(minHeight: reader.minimumHeight, alignment: .top)
                .background(StandardTimelineScrollAttachment(reader: reader, onResolve: { scroll in
                    reader.scroll = scroll
                    input.onScrollView(scroll)
                    checkVisibility()
                }, onLayout: {
                    if policy.followsLatest {
                        checkTailAfterLayout()
                    } else if reader.minimumHeight != nil && reader.settlement == nil && reader.preparingTail == 0 {
                        settleReadingExtent()
                    }
                    if reader.textAnchor != nil || (pendingRestore != nil && !policy.restoring) {
                        scheduleTextRestoration()
                    }
                    if reader.awaitingKeyboardLayout {
                        reader.awaitingKeyboardLayout = false
                        diagnose("keyboard-first-layout")
                    }
                }))
            }
            .accessibilityIdentifier("conversation-timeline")
            .scrollPosition($position, anchor: .bottom)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.bottom, for: .alignment)
            .defaultScrollAnchor(policy.followsLatest && !policy.interacting ? .bottom : nil, for: .sizeChanges)
            .contentMargins(.top, input.topOverlayHeight, for: .scrollContent)
            .scrollIndicators(.hidden)
            .scrollClipDisabled()
            .scrollDismissesKeyboard(.interactively)
            .coordinateSpace(name: coordinate)
            .onScrollGeometryChange(for: StandardTimelineLayoutSize.self) { geometry in
                StandardTimelineLayoutSize(content: geometry.contentSize.height,
                    viewport: geometry.containerSize, topInset: geometry.contentInsets.top,
                    bottomInset: geometry.contentInsets.bottom)
            } action: { old, size in
                diagnose("layout", limited: true)
                if old.viewport != size.viewport || old.topInset != size.topInset || old.bottomInset != size.bottomInset {
                    reader.recovery.reset()
                    reader.clearReadingExtent()
                    input.handle.motion.setHeldTail(nil)
                }
                if old != size { reader.lateEnd = nil }
                checkTailAfterLayout()
                checkVisibility()
            }
            .onScrollGeometryChange(for: StandardTimelineMetrics.self) { geometry in
                return .init(size: geometry.containerSize, top: input.topOverlayHeight,
                    nearTop: geometry.contentOffset.y <= -geometry.contentInsets.top + 80,
                    atBottom: PadStandardTimelinePolicy.bottomReached(
                        visibleBottom: geometry.visibleRect.maxY, contentHeight: geometry.contentSize.height),
                    underfilled: geometry.contentSize.height <= geometry.containerSize.height
                        - geometry.contentInsets.top - geometry.contentInsets.bottom + 1)
            } action: { _, value in
                diagnose("geometry-before")
                metrics = value; reader.readingRect = value.readingRect
                var next = policy
                next.observeBottom(value.atBottom, keyboardChanging: input.keyboard.isChanging,
                                   source: reader.bottomSource(interacting: policy.interacting,
                                                               atBottom: value.atBottom))
                if next != policy { policy = next }
                if next.followsLatest {
                    reader.clearReadingExtent()
                    input.handle.motion.setHeldTail(nil)
                    if !value.atBottom { checkTailAfterLayout() }
                }
                input.onNearTop(value.nearTop, policy.interacting, value.underfilled)
                publishPresentation()
                diagnose("geometry-after")
            }
            .onScrollPhaseChange { _, phase, context in
                diagnose("phase-\(String(describing: phase))-before")
                if phase == .interacting && !reader.draggingThumb {
                    beginInteraction(bottom: PadStandardTimelinePolicy.bottomReached(
                        visibleBottom: context.geometry.visibleRect.maxY,
                        contentHeight: context.geometry.contentSize.height))
                } else if phase == .idle && !reader.draggingThumb && policy.interacting {
                    endInteraction(bottom: PadStandardTimelinePolicy.bottomReached(
                        visibleBottom: context.geometry.visibleRect.maxY,
                        contentHeight: context.geometry.contentSize.height))
                }
                input.onNearTop(metrics.nearTop, policy.interacting, metrics.underfilled)
                publishPresentation()
                diagnose("phase-\(String(describing: phase))-after")
            }
            // Observe the message scroll view before inserting the composer,
            // which contains its own horizontal quick-message scroll view.
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if Composer.self != EmptyView.self {
                    input.composer.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                        if abs(input.handle.composerHeight - height) > 0.5 { input.handle.composerHeight = height }
                    }
                }
            }
            .onPreferenceChange(StandardTimelineFrames.self) { frames in
                let bookmark = policy.interacting ? nil : pendingRestore ?? reader.bookmark ?? readingPosition()
                if policy.followsLatest, let id = input.ids.last, reader.frames[id] != frames[id] {
                    checkTailAfterLayout()
                }
                if let id = bookmark?.entryID, let frame = reader.frames[id], frames[id] == nil {
                    reader.previousFrame = (id, frame)
                }
                reader.frames = frames
                restoreArchivedAnchor(bookmark)
                finishRestorationIfRealized()
                updateHeldTail()
                publishPresentation()
                if input.tracksVisibleFrames { input.onVisibleFrames(frames, metrics.size) }
            }
            .onChange(of: input.ready, initial: true) { _, ready in
                guard ready, !placed else { return }
                placed = true; policy.begin(saved: input.savedPosition)
                pendingRestore = input.savedPosition?.followsLatest == false
                    ? input.savedPosition?.resolvingRowID({ input.rowAliases[$0] }) : nil
                withoutAnimation {
                    if let id = pendingRestore?.entryID { position.scrollTo(id: id, anchor: .top) }
                }
                diagnose("ready")
                bindFollowingTail()
                checkVisibility()
            }
            .onChange(of: contentRevision) {
                reader.lateEnd = nil
                policy.contentChanged(); publishPresentation(); diagnose("content", limited: true)
            }
            .onChange(of: input.bottomOverlayHeight) {
                reader.lateEnd = nil
                updateHeldTail()
            }
            .onChange(of: input.keyboard) {
                reader.recovery.reset()
                reader.lateEnd = nil
                input.handle.motion.setHeldTail(nil)
                diagnose("keyboard-before")
                policy.observeBottom(metrics.atBottom, keyboardChanging: input.keyboard.isChanging)
                attach(); publishPresentation()
                if !input.keyboard.isChanging, !policy.interacting,
                   let id = pendingRestore?.entryID {
                    if reader.frames[id] != nil { finishRestorationIfRealized() }
                    else { withoutAnimation { position.scrollTo(id: id, anchor: .top) } }
                }
                checkTailAfterLayout()
                diagnose("keyboard-after")
                // This is explicitly a next-runloop sample, not proof of layout completion.
                if !input.keyboard.isChanging {
                    reader.awaitingKeyboardLayout = true
                    DispatchQueue.main.async { diagnose("keyboard-next-runloop") }
                }
            }
            .onChange(of: input.ids) { previous, current in
                reader.recovery.reset()
                reader.lateEnd = nil
                if previous.last != current.last {
                    reader.textAnchor = nil
                    input.handle.motion.setHeldTail(nil)
                }
                attach()
                preserveReadingRow(previous: previous, current: current)
                // Rebind a previous explicit ID target when a new tail arrives.
                // Same-ID streaming growth continues using the system size anchor.
                if previous.last != current.last, policy.followsLatest, !policy.interacting,
                   let tail = current.last {
                    if placed, !previous.isEmpty, !previous.contains(tail) { liveInsertion = (tail, CACurrentMediaTime()) }
                    bindFollowingTail(force: true)
                }
                checkVisibility()
                diagnose("message-ids-changed", limited: true)
            }
            .onChange(of: policy) { old, _ in
                diagnose("policy-changed", previous: old)
            }
            .onAppear { attach(); diagnose("appear") }
            .onDisappear { diagnose("disappear"); save(); detach() }
        }
    }
    private func beginInteraction(bottom: Bool? = nil) {
        reader.resetReading()
        reader.startOffset = reader.scroll?.contentOffset.y
        reader.gesture.beginInteraction(followsLatest: policy.followsLatest, translationY: reader.translation,
                                        viewportHeight: metrics.size.height, keyboardVisible: input.keyboard.isVisible)
        let first = input.ids.first { $0 != "__history__" }
        input.handle.motion.begin(firstRowID: first)
        input.handle.motion.setHeldTail(nil)
        if first != nil { placed = true }
        pendingRestore = nil
        policy.beginInteraction(bottom: bottom)
        input.onUserInteraction()
    }
    private func endInteraction(bottom: Bool? = nil) {
        guard policy.interacting else { return }
        let geometry = reader.geometry
        let thumbTarget = reader.thumbTarget
        let reached = thumbTarget.flatMap { target in geometry.map { target >= $0.maximum - 0.5 } }
            ?? bottom ?? geometry?.isAtBottom ?? policy.atBottom
        let towardEnd = thumbTarget != nil || reader.movedTowardTail
        let keyboard = input.keyboard.isChanging
        let gestureFollow = reader.gesture.finish(isNearBottom: reached, translationY: reader.translation,
            viewportHeight: metrics.size.height, keyboardChanged: keyboard)
        if !reached && towardEnd && thumbTarget == nil && !keyboard { reader.lateEnd = geometry }
        reader.thumbTarget = nil
        policy.endInteraction(bottom: reached, keyboardChanging: keyboard && gestureFollow == true,
                              userReachedBottom: towardEnd || policy.followsLatest)
        if !policy.followsLatest {
            reader.bookmark = readingPosition()
            if reader.bookmark != nil { reader.captureReadingExtent() }
        }
        input.handle.motion.end()
        updateHeldTail()
        flushImageGeometryChanges()
        publishPresentation()
        save()
    }
    private func publishPresentation() {
        checkVisibility()
        let show = placed && policy.showsJump(hasMessages: input.ids.contains { $0 != "__history__" },
            keyboardVisible: input.keyboard.isVisible, keyboardChanging: input.keyboard.isChanging)
        if input.handle.showsJump != show { input.handle.showsJump = show }
        if input.handle.hasNewMessagesBelow != policy.unreadBelow { input.handle.hasNewMessagesBelow = policy.unreadBelow }
    }
    private func updateHeldTail() {
        let visible = reader.readingRect
        let height = visible.height - input.bottomOverlayHeight
        guard placed, !policy.followsLatest, !policy.interacting, !policy.restoring,
              !input.keyboard.isChanging, height > 0, let id = input.ids.last,
              let tail = reader.frames[id], tail.minY <= visible.minY,
              tail.maxY - visible.minY > 2 * height else {
            input.handle.motion.setHeldTail(nil)
            return
        }
        input.handle.motion.setHeldTail(id)
    }

    private func settleReadingExtent() {
        reader.settlement?.cancel()
        reader.settlement = nil
        guard let floor = reader.minimumHeight, reader.naturalHeight < floor - 0.5 else { return }
        // A stream can continuously replace its in-flight render task. Waiting
        // for it to finish while looking at only the spacer strands the reader.
        if reader.geometry?.readingExtentHidesContent(naturalHeight: reader.naturalHeight) == true {
            reader.clearReadingExtent()
            input.handle.motion.setHeldTail(nil)
            checkVisibility()
            return
        }
        guard reader.preparingTail == 0 else { return }
        // A projection and its replacement body can arrive in separate layout
        // passes. Only a contraction through the reading edge needs coalescing.
        reader.settlement = Task { @MainActor in
            do { try await Task.sleep(for: .milliseconds(80)) } catch { return }
            reader.settlement = nil
            guard reader.preparingTail == 0, input.handle.owner == owner, !policy.interacting, !policy.followsLatest,
                  reader.minimumHeight == floor, reader.naturalHeight < floor - 0.5 else { return }
            reader.minimumHeight = nil
            reader.bookmark = nil
            pendingRestore = nil
            reader.textAnchor = nil
        }
    }

    private func correctOffset(by delta: CGFloat) {
        guard delta.isFinite, abs(delta) > 0.5, let geometry = reader.geometry else { return }
        let target = min(geometry.maximum, max(geometry.minimum, geometry.offset + delta))
        withoutAnimation { position.scrollTo(y: target - geometry.minimum) }
    }

    private func scheduleTextRestoration() {
        guard !reader.restorationScheduled else { return }
        reader.restorationScheduled = true
        DispatchQueue.main.async {
            reader.restorationScheduled = false
            guard input.handle.owner == owner, !policy.interacting, !policy.followsLatest,
                  !input.keyboard.isChanging else { return }
            guard let anchor = reader.textAnchor else {
                finishRestorationIfRealized()
                return
            }
            reader.textAnchor = nil
            guard let bookmark = pendingRestore, bookmark.entryID == reader.tailID,
                  let delta = reader.resolveTextOffset(anchor),
                  let id = bookmark.entryID, let frame = reader.frames[id] else {
                finishRestorationIfRealized()
                return
            }
            pendingRestore = nil
            reader.bookmark = .init(followsLatest: false, entryID: id,
                minY: Double(frame.minY - reader.readingRect.minY - delta))
            correctOffset(by: delta)
        }
    }
    private func attach() {
        reader.tailID = input.ids.last
        input.handle.owner = owner
        imageStore?.geometryOwner = owner
        imageStore?.commitGeometry = { commit in
            reader.imageGeometryCommits.append(commit)
            flushImageGeometryChanges()
        }
        input.handle.jump = {
            diagnose("jump-before")
            reader.draggingThumb = false
            reader.resetReading()
            input.handle.motion.setHeldTail(nil)
            input.handle.motion.end()
            pendingRestore = nil; policy.jump()
            flushImageGeometryChanges()
            // An explicit jump owns the viewport immediately, even during a
            // finger drag or inertia. Stop native motion before ScrollPosition
            // takes over; otherwise the ongoing gesture can discard the request.
            if let scroll = reader.scroll {
                scroll.panGestureRecognizer.isEnabled = false
                scroll.panGestureRecognizer.isEnabled = true
                scroll.setContentOffset(scroll.contentOffset, animated: false)
            }
            bindFollowingTail(force: true)
            publishPresentation()
            diagnose("jump-after")
        }
        input.handle.scrollToEntry = { id in
            reader.draggingThumb = false
            reader.resetReading()
            input.handle.motion.setHeldTail(nil)
            input.handle.motion.end()
            policy.endInteraction(userReachedBottom: false)
            let target = PadTimelineReadingPosition.resolve(id) { input.rowAliases[$0] } ?? id
            let bookmark = PadTimelineReadingPosition(followsLatest: false, entryID: target, minY: 0)
            pendingRestore = bookmark
            policy.begin(saved: bookmark)
            withoutAnimation { position.scrollTo(id: target, anchor: .top) }
            checkVisibility()
        }
        input.handle.scrollToOffset = { offset in
            reader.thumbTarget = offset
            pendingRestore = nil; policy.restored()
            withoutAnimation { position.scrollTo(y: offset + (reader.scroll?.adjustedContentInset.top ?? 0)) }
        }
        input.handle.currentPosition = { readingPosition() }
        input.handle.scrollbarInteraction = { active in
            reader.draggingThumb = active
            if active { beginInteraction() }
            else { endInteraction() }
        }
    }
    private func flushImageGeometryChanges() {
        guard !policy.interacting, !reader.imageGeometryCommits.isEmpty else { return }
        let commits = reader.imageGeometryCommits
        reader.imageGeometryCommits.removeAll(keepingCapacity: true)
        if pendingRestore == nil, let bookmark = readingPosition(), !bookmark.followsLatest {
            pendingRestore = bookmark
        }
        withoutAnimation { commits.forEach { $0() } }
    }
    private func detach() {
        guard input.handle.owner == owner else { return }
        reader.draggingThumb = false
        reader.resetReading()
        input.handle.motion.setHeldTail(nil)
        input.handle.motion.end()
        policy.endInteraction(userReachedBottom: false)
        if imageStore?.geometryOwner == owner {
            imageStore?.commitGeometry = nil; imageStore?.geometryOwner = nil
        }
        let commits = reader.imageGeometryCommits
        reader.imageGeometryCommits.removeAll()
        commits.forEach { $0() }
        input.handle.owner = nil; input.handle.jump = nil; input.handle.scrollToEntry = nil
        input.handle.scrollToOffset = nil
        input.handle.currentPosition = nil; input.handle.scrollbarInteraction = nil
    }
    private var messageViewport: CGRect {
        var rect = reader.readingRect
        rect.size.height = max(0, rect.height - input.bottomOverlayHeight)
        return rect
    }

    private func checkVisibility() {
        let viewport = messageViewport
        guard placed, !policy.interacting, !input.keyboard.isChanging,
              input.handle.owner == owner, let last = input.ids.last, last != "__history__",
              !viewport.isEmpty, reader.scroll != nil else { return }
        if reader.hasVisibleMessage(in: viewport) {
            reader.recovery.reset()
            return
        }
        reader.recovery.schedule { attempt in
            guard input.handle.owner == owner, reader.tailID == last, !policy.interacting,
                  !reader.draggingThumb, !input.keyboard.isChanging,
                  let scroll = reader.scroll, scroll.window != nil,
                  !scroll.isTracking, !scroll.isDragging, !scroll.isDecelerating,
                  !messageViewport.isEmpty, !reader.hasVisibleMessage(in: messageViewport) else { return false }
            let bookmark = (pendingRestore ?? reader.bookmark)?.resolvingRowID { input.rowAliases[$0] }
            guard let target = policy.recoveryTarget(ids: input.ids, bookmarkID: bookmark?.entryID,
                                                      visibleID: position.viewID as? String) else { return false }

            reader.clearReadingExtent()
            reader.textAnchor = nil
            input.handle.motion.setHeldTail(nil)
            // A repeated scrollTo can be a no-op when the lazy stack thinks
            // the requested ID is already at the edge. Recreate only that
            // stack on a confirmed second miss, keeping the reader and cache.
            withoutAnimation {
                if attempt == .retry { stackGeneration &+= 1 }
                if !policy.followsLatest {
                    pendingRestore = bookmark?.entryID == target ? bookmark :
                        .init(followsLatest: false, entryID: target, minY: 0)
                }
                position.scrollTo(id: target, anchor: policy.followsLatest ? .bottom : .top)
            }
            diagnose(attempt == .restore ? "missing-rows-restore" : "missing-rows-retry")
            return true
        }
    }

    private func checkTailAfterLayout() {
        guard placed, policy.followsLatest, !policy.interacting, !reader.tailCheckScheduled else { return }
        // The UIScrollView can still expose the *previous* bottom during the
        // SwiftUI geometry callback. Let the system size anchor go first.
        reader.tailCheckScheduled = true
        DispatchQueue.main.async {
            reader.tailCheckScheduled = false
            guard policy.followsLatest, !policy.interacting, !input.keyboard.isChanging,
                  input.handle.owner == owner, reader.tailID == input.ids.last,
                  let scroll = reader.scroll, !scroll.isTracking, !scroll.isDragging, !scroll.isDecelerating,
                  let geometry = reader.geometry else { return }
            guard let id = reader.tailID, id != "__history__", !messageViewport.isEmpty else { return }
            // A lazy stack's estimated bottom can be correct even with no
            // realized row at that offset. Empty viewports are confirmed by
            // checkVisibility before they are repaired.
            guard reader.hasVisibleMessage(in: messageViewport) else {
                checkVisibility()
                return
            }
            if policy.tailIsSettled(geometry, frame: reader.frames[id], viewport: messageViewport) {
                reader.correctedLayout = nil
                return
            }
            let size = StandardTimelineLayoutSize(content: geometry.contentHeight, viewport: scroll.bounds.size,
                topInset: geometry.topInset, bottomInset: geometry.bottomInset)
            guard size != reader.correctedLayout else { return }
            reader.correctedLayout = size
            bindFollowingTail(force: true)
        }
    }
    private func bindFollowingTail(force: Bool = false) {
        guard placed, policy.followsLatest, !policy.interacting, !policy.restoring,
              pendingRestore == nil, let tail = input.ids.last,
              force || position.viewID as? String != tail else { return }
        // Bind the actual last row at its bottom; edge positioning includes
        // safe-area insets differently and overscrolls this transparent layout.
        withoutAnimation { position.scrollTo(id: tail, anchor: .bottom) }
        diagnose("following-tail-bound")
    }
    private func readingPosition(in surviving: [String]? = nil) -> PadTimelineReadingPosition? {
        guard placed, !policy.restoring || surviving != nil else { return nil }
        if policy.followsLatest { return .init(followsLatest: true, entryID: nil, minY: 0) }
        let visible = messageViewport
        guard let entry = reader.frames.lazy.filter({ $0.key != "__history__"
            && PadTimelineVisibilityRecovery.isVisible($0.value, in: visible)
            && (surviving?.contains($0.key) ?? true) }).min(by: { $0.value.minY < $1.value.minY }) else { return nil }
        return .init(followsLatest: false, entryID: entry.key,
            minY: Double(entry.value.minY - reader.readingRect.minY))
    }
    private func save() { if let bookmark = readingPosition() { input.onSave(bookmark) } }
    private func preserveReadingRow(previous: [String], current: [String]) {
        guard !policy.interacting, !policy.followsLatest,
              let bookmark = pendingRestore ?? reader.bookmark ?? readingPosition() else { return }
        restoreArchivedAnchor(bookmark)
        let target = pendingRestore ?? bookmark
        guard let id = target.entryID, let index = current.firstIndex(of: id) else {
            reader.clearReadingExtent()
            pendingRestore = readingPosition(in: current)
            reader.bookmark = pendingRestore
            if pendingRestore == nil { policy.restored() }
            return
        }
        // A lazy stack can report an empty preference while a surviving row
        // changes index. Target its existing fraction directly, never its top.
        let moved = !previous.indices.contains(index) || previous[index] != id
        if moved, !input.keyboard.isChanging, reader.textAnchor == nil,
           let frame = reader.frames[id] ?? (reader.previousFrame?.id == id ? reader.previousFrame?.frame : nil) {
            pendingRestore = nil
            reader.bookmark = target
            align(target, id: id, frame: frame)
            policy.restored()
            return
        }
        pendingRestore = target
        reader.bodyDidChange()
        if policy.restoring, reader.frames[id] == nil, !input.keyboard.isChanging {
            withoutAnimation { position.scrollTo(id: id, anchor: .top) }
        }
    }
    private func restoreArchivedAnchor(_ bookmark: PadTimelineReadingPosition?) {
        guard !policy.followsLatest, !policy.interacting, let bookmark else { return }
        let mapped = bookmark.resolvingRowID { input.rowAliases[$0] }
        guard mapped.entryID != bookmark.entryID, let id = mapped.entryID else { return }
        pendingRestore = mapped
        reader.bookmark = mapped
        reader.textAnchor = nil
        if !input.keyboard.isChanging {
            withoutAnimation { position.scrollTo(id: id, anchor: .top) }
        }
    }
    private func finishRestorationIfRealized() {
        guard let bookmark = pendingRestore?.resolvingRowID({ input.rowAliases[$0] }),
              let id = bookmark.entryID, let frame = reader.frames[id], !frame.isEmpty,
              !policy.interacting, !input.keyboard.isChanging, metrics.readingRect.height > 0 else { return }
        // One alignment after ID realization, never continuous anchor correction.
        if reader.textAnchor != nil {
            scheduleTextRestoration()
            return
        }
        pendingRestore = nil
        reader.bookmark = bookmark
        if abs(frame.minY - metrics.readingRect.minY - CGFloat(bookmark.minY)) > 0.5 {
            align(bookmark, id: id, frame: frame)
        }
        policy.restored()
        if reader.minimumHeight == nil { reader.captureReadingExtent() }
        diagnose("restoration-completed")
    }
    private func align(_ bookmark: PadTimelineReadingPosition, id: String, frame: CGRect) {
        // Frames describe the painted message. The SwiftUI scroll target
        // additionally includes first/last spacing and the floating shortcuts.
        let top = id == input.ids.first ? PadTimelineLayoutMetrics.verticalPadding : 0
        let bottom = id == input.ids.last ? max(PadTimelineLayoutMetrics.bottomMessageGap, input.bottomOverlayHeight) : 0
        guard let y = PadStandardTimelinePolicy.restorationAnchor(minY: CGFloat(bookmark.minY) - top,
            viewportHeight: metrics.readingRect.height, rowHeight: frame.height + top + bottom) else {
            correctOffset(by: frame.minY - metrics.readingRect.minY - CGFloat(bookmark.minY))
            return
        }
        withoutAnimation { position.scrollTo(id: id, anchor: UnitPoint(x: 0.5, y: y)) }
    }
    private func diagnose(_ event: String, limited: Bool = false,
                          previous: PadStandardTimelinePolicy? = nil) {
        #if DEBUG
        let now = ProcessInfo.processInfo.systemUptime
        if limited {
            guard now - reader.lastDiagnosticSample >= 0.5 else { return }
            reader.lastDiagnosticSample = now
        }
        var flags = ["followsLatest": policy.followsLatest, "atBottom": policy.atBottom,
            "interacting": policy.interacting, "restoring": policy.restoring,
            "keyboardVisible": input.keyboard.isVisible, "keyboardChanging": input.keyboard.isChanging,
            "positionedByUser": position.isPositionedByUser, "hasEdge": position.edge != nil,
            "hasPoint": position.point != nil, "hasViewID": position.viewID != nil,
            "pendingRestore": pendingRestore != nil, "placed": placed]
        if let previous {
            flags["previousFollowsLatest"] = previous.followsLatest
            flags["previousAtBottom"] = previous.atBottom
            flags["previousInteracting"] = previous.interacting
            flags["previousRestoring"] = previous.restoring
        }
        var numbers: [String: Double] = ["composerHeight": Double(input.handle.composerHeight),
            "containerHeight": Double(metrics.size.height), "messageCount": Double(input.ids.count)]
        flags["hasVisibleMessage"] = reader.hasVisibleMessage(in: messageViewport)
        numbers["naturalHeight"] = Double(reader.naturalHeight)
        numbers["minimumHeight"] = Double(reader.minimumHeight ?? 0)
        // Cumulative counters piggyback on existing diagnostic samples: no
        // per-measurement logging, timer, observed state or disk write.
        numbers["textSizeQueries"] = Double(PadMessageLayout.sizeQueries)
        numbers["textSystemMeasurements"] = Double(PadMessageLayout.systemMeasurements)
        if let scroll = reader.scroll {
            let insets = scroll.adjustedContentInset
            numbers["boundsHeight"] = Double(scroll.bounds.height)
            numbers["offsetY"] = Double(scroll.contentOffset.y)
            numbers["contentHeight"] = Double(scroll.contentSize.height)
            numbers["insetTop"] = Double(insets.top)
            numbers["insetBottom"] = Double(insets.bottom)
            numbers["visibleTop"] = Double(scroll.contentOffset.y + insets.top)
            numbers["visibleBottom"] = Double(scroll.contentOffset.y + scroll.bounds.height - insets.bottom)
            numbers["bottomGap"] = Double(scroll.contentSize.height - scroll.contentOffset.y - scroll.bounds.height + insets.bottom)
            flags["nativeDragging"] = scroll.isDragging
            flags["nativeDecelerating"] = scroll.isDecelerating
        }
        PadTimelineDiagnosticLog.shared.append(.init(event: event, page: owner, flags: flags,
            numbers: numbers.filter { $0.value.isFinite }))
        #endif
    }
    private func withoutAnimation(_ action: () -> Void) {
        var transaction = Transaction(animation: nil); transaction.disablesAnimations = true
        withTransaction(transaction, action)
    }
}

#endif

/// Safe-area inset changes can settle after the content/viewport size update.
/// Offsets are intentionally excluded: ordinary scrolling must not rebind the tail.
private struct StandardTimelineLayoutSize: Equatable {
    let content: CGFloat
    let viewport: CGSize
    let topInset: CGFloat
    let bottomInset: CGFloat
}
private struct StandardTimelineMetrics: Equatable {
    var size: CGSize = .zero
    var top: CGFloat = 0
    var nearTop = false
    var atBottom = true
    var underfilled = false
    var readingRect: CGRect {
        // ScrollGeometry.containerSize already excludes the scroll insets.
        // Its height must not have the header subtracted a second time.
        CGRect(x: 0, y: top, width: size.width, height: max(0, size.height))
    }
}
@MainActor @Observable final class StandardTimelineReader {
    @ObservationIgnored var draggingThumb = false
    @ObservationIgnored lazy var worker = ConversationMessageRenderer(premeasureAgentText: false)
    @ObservationIgnored var imageGeometryCommits: [@MainActor () -> Void] = []
    @ObservationIgnored var lastDiagnosticSample: TimeInterval = 0
    @ObservationIgnored var awaitingKeyboardLayout = false
    @ObservationIgnored var frames: [String: CGRect] = [:]
    @ObservationIgnored var readingRect = CGRect.zero
    @ObservationIgnored let recovery = PadTimelineVisibilityRecovery()
    @ObservationIgnored weak var scroll: UIScrollView?
    @ObservationIgnored var gesture = PadTimelineFollowGesture()
    @ObservationIgnored var startOffset: CGFloat?
    @ObservationIgnored var thumbTarget: CGFloat?
    @ObservationIgnored var lateEnd: PadNativeTimelineGeometry?
    @ObservationIgnored var bookmark: PadTimelineReadingPosition?
    @ObservationIgnored var previousFrame: (id: String, frame: CGRect)?
    @ObservationIgnored var naturalHeight: CGFloat = 0
    @ObservationIgnored var tailID: String?
    @ObservationIgnored var tailCheckScheduled = false
    @ObservationIgnored fileprivate var correctedLayout: StandardTimelineLayoutSize?
    @ObservationIgnored var preparingTail = 0
    @ObservationIgnored var settlement: Task<Void, Never>?
    var minimumHeight: CGFloat?

    func hasVisibleMessage(in viewport: CGRect) -> Bool {
        frames.contains { id, frame in
            id != "__history__" && PadTimelineVisibilityRecovery.isVisible(frame, in: viewport)
        }
    }

    var translation: CGFloat {
        guard let scroll else { return 0 }
        return scroll.panGestureRecognizer.translation(in: scroll).y
    }
    var geometry: PadNativeTimelineGeometry? {
        guard let scroll else { return nil }
        return .init(contentHeight: scroll.contentSize.height, viewportHeight: scroll.bounds.height,
            topInset: scroll.adjustedContentInset.top, bottomInset: scroll.adjustedContentInset.bottom,
            offset: scroll.contentOffset.y)
    }
    var movedTowardTail: Bool {
        guard let startOffset, let scroll else { return false }
        return scroll.contentOffset.y > startOffset + 0.5 || translation < -0.5
    }
    func bottomSource(interacting: Bool, atBottom: Bool) -> PadStandardTimelinePolicy.BottomSource {
        if interacting {
            if draggingThumb {
                guard let thumbTarget, let geometry else { return .layout }
                return !atBottom || thumbTarget >= geometry.maximum - 0.5 ? .gesture : .layout
            }
            gesture.record(translationY: translation)
            return !atBottom || movedTowardTail ? .gesture : .layout
        }
        defer { lateEnd = nil }
        guard atBottom, let lateEnd, let geometry,
              PadStandardTimelinePolicy.confirmsBottom(after: lateEnd, now: geometry) else { return .layout }
        return .finalGesturePosition
    }

    func captureReadingExtent() {
        guard let geometry, geometry.viewportHeight > 0, !geometry.isAtBottom else { return }
        let edge = geometry.offset + geometry.viewportHeight - geometry.bottomInset
        minimumHeight = min(geometry.contentHeight, max(0, edge))
    }
    func clearReadingExtent() {
        settlement?.cancel()
        settlement = nil
        minimumHeight = nil
    }
    func resetReading() {
        recovery.reset()
        clearReadingExtent()
        correctedLayout = nil
        bookmark = nil
        previousFrame = nil
        lateEnd = nil
        startOffset = nil
        thumbTarget = nil
        textAnchor = nil
        gesture.reset()
    }

    struct TextAnchor {
        let view: ObjectIdentifier
        let character: Int
        let distance: CGFloat
    }
    @ObservationIgnored weak var tailText: UITextView?
    @ObservationIgnored var textAnchor: TextAnchor?
    @ObservationIgnored var restorationScheduled = false
    @ObservationIgnored weak var layoutProbe: UIView?

    // Same-height Markdown replacements need one post-layout sample too.
    func bodyDidChange() { layoutProbe?.setNeedsLayout() }

    func finishedPreparingTail() {
        preparingTail -= 1
        if preparingTail == 0 && minimumHeight != nil { bodyDidChange() }
    }

    func captureTextAnchor() {
        guard let scroll, let text = tailText, text.window != nil, !text.isFirstResponder,
              text.selectedRange.length == 0, text.isDescendant(of: scroll) else { return }
        let top = scroll.bounds.minY + scroll.adjustedContentInset.top
        let visible = text.convert(CGRect(x: scroll.bounds.minX, y: top, width: scroll.bounds.width,
                                          height: readingRect.height), from: scroll)
        guard visible.minY > 0, visible.minY < text.bounds.height,
              let line = PadMessageText.Coordinator.captureLine(in: text, visible: visible) else { return }
        textAnchor = TextAnchor(view: ObjectIdentifier(text), character: line.character,
                                distance: line.y - visible.minY)
    }
    func resolveTextOffset(_ anchor: TextAnchor) -> CGFloat? {
        guard let scroll, let text = tailText, ObjectIdentifier(text) == anchor.view,
              !text.isFirstResponder, text.selectedRange.length == 0, text.isDescendant(of: scroll),
              let y = PadMessageText.Coordinator.lineTop(in: text, utf16Index: anchor.character) else { return nil }
        let line = text.convert(CGPoint(x: 0, y: y), to: scroll)
        return line.y - scroll.bounds.minY - scroll.adjustedContentInset.top - anchor.distance
    }
}
private struct StandardTimelineFrames: PreferenceKey {
    static var defaultValue: [String: CGRect] { [:] }
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, next in next })
    }
}
/// Passive read-only attachment for the existing drag-only scrollbar.
private struct StandardTimelineScrollAttachment: UIViewRepresentable {
    let reader: StandardTimelineReader
    let onResolve: (UIScrollView) -> Void
    let onLayout: () -> Void
    func makeUIView(context: Context) -> Attachment {
        let view = Attachment(); view.onResolve = onResolve; view.onLayout = onLayout; return view
    }
    func updateUIView(_ view: Attachment, context: Context) {
        reader.layoutProbe = view
        view.onResolve = onResolve; view.onLayout = onLayout
    }
    final class Attachment: UIView {
        var onResolve: ((UIScrollView) -> Void)?
        var onLayout: (() -> Void)?
        private weak var resolved: UIScrollView?
        override func didMoveToWindow() { super.didMoveToWindow(); resolve() }
        override func layoutSubviews() { super.layoutSubviews(); resolve(); onLayout?() }
        private func resolve() {
            guard resolved == nil, window != nil else { return }
            var parent = superview
            while let view = parent {
                if let scroll = view as? UIScrollView, !(scroll is UITextView) {
                    resolved = scroll
                    DispatchQueue.main.async { [weak self, weak scroll] in
                        if let scroll { self?.onResolve?(scroll) }
                    }
                    return
                }
                parent = view.superview
            }
        }
    }
}
