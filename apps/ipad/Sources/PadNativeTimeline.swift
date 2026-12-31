import SwiftUI
import UIKit
import Observation
import OSLog
import Combine
import ChatLayout
import CorptieClientCore
import CorptieConversation

private extension ConversationMessageRenderer {
    // Use the same renderer and cache as the hosted rows. For full-lane
    // replies the exact text width is already known before the first layout.
    func prepareMessages(_ messages: [ClientMessage], session: String, isPhone: Bool,
                         size: DynamicTypeSize, lane: CGFloat, noteSize: CGFloat) async {
        let width = PadMessageLayout.fullLaneTextWidth(lane)
        for message in messages {
            guard !Task.isCancelled else { return }
            let raw = ConversationMessageDisplayText.resolve(text: message.text,
                presentationText: message.presentationText, title: message.title, type: message.type,
                hasImages: !message.images.isEmpty)
            let body = MessageImageGalleryLayout.bodyText(
                ConversationMessageImageReference.removing(ConversationMessageImageReference.parse(raw), from: raw),
                hasImages: !message.images.isEmpty)
            let user = message.type == "userMessage"
            let note = ConversationReplyProgressProjection.isProgressNote(message)
            let request = ConversationMessageRenderer.Request(sessionID: session, messageID: message.id,
                text: body, style: user ? .user : .agent,
                typography: note ? .commentary(bodySize: noteSize)
                    : PadPhoneTypography.message(user ? .user : .assistant, isPhone: isPhone, size: size))
            guard let content = try? await prepare(request), !Task.isCancelled else { continue }
            if !user, message.messageOrigin != "scheduled_task", message.images.isEmpty,
               ConversationSkin.defaultSessionSkin.surface(for: .assistant) == .plain {
                _ = try? await layout(content, width: note ? PadTimelineLayoutMetrics.noteWidth(lane: lane) : width)
            }
        }
    }
}

struct PadNativeTimelineRowVersion: Equatable, Sendable {
    var messages: [ClientMessage] = []
    var decoration: String = ""
    var expanded = false
    var canRespond = false
    var canFork = false
    var executionTurn: ConversationExecutionTurn? = nil
    var failureDetail: String? = nil
    var replyState: ConversationProcessState? = nil
    var isReplyTail = false
    var replyStartedAt: Date? = nil
    var replyEndedAt: Date? = nil
    var progress: PadProgressRow? = nil
    var noteSize: CGFloat? = nil
    var automationGuide: ProcessTimelineGuide.Segment? = nil
    var spacingAfter: CGFloat? = nil
}

/// Only presentation transitions are observed. Offsets never invalidate SwiftUI.
@MainActor @Observable
final class PadNativeTimelineHandle {
    @ObservationIgnored let motion = PadTimelineMotion()
    var showsJump = false
    var composerHeight: CGFloat = 0
    var hasNewMessagesBelow = false
    @ObservationIgnored var jump: (() -> Void)?
    @ObservationIgnored var scrollToEntry: ((String) -> Void)?
    @ObservationIgnored var scrollToOffset: ((CGFloat) -> Void)?
    @ObservationIgnored var currentPosition: (() -> PadTimelineReadingPosition?)?
    @ObservationIgnored var scrollbarInteraction: ((Bool) -> Void)?
    @ObservationIgnored var owner: UUID?
}

/// Type-erased presentation access for native integration verification; the
/// controller's hosted row/composer types need not leak out of the container.
@MainActor protocol PadNativeTimelinePresentationSource: AnyObject {
    var presentationHandle: PadNativeTimelineHandle { get }
}

/// The collection owns data identity. Only this hosted row observes its lane.
@MainActor @Observable final class PadTimelineLane {
    let id: String
    private(set) var width: CGFloat
    var usingTemporarySize = false
    let allowsPreview: Bool
    @ObservationIgnored weak var target: PadMessageText.Coordinator?

    init(id: String, width: CGFloat, allowsPreview: Bool) {
        self.id = id
        self.width = width
        self.allowsPreview = allowsPreview
    }

    func apply(_ next: CGFloat) {
        if width != next { width = next }
    }
}

private struct PadHostedRow<Row: View>: View {
    let lane: PadTimelineLane
    let content: (String, CGFloat) -> Row?

    var body: some View {
        let width = lane.width
        content(lane.id, width)
            .frame(width: width)
            .environment(\.padResizeLane, lane)
            .environment(\.padUsesTemporarySize, lane.usingTemporarySize)
    }
}

struct PadNativeTimeline<Row: View, Composer: View>: UIViewControllerRepresentable {
    let ids: [String]
    let versions: [String: PadNativeTimelineRowVersion]
    let ready: Bool
    let savedPosition: PadTimelineReadingPosition?
    let jumpRevision: UInt64
    let keyboard: PadKeyboardViewport
    let handle: PadNativeTimelineHandle
    var topOverlayHeight: CGFloat = 0
    var bottomOverlayHeight: CGFloat = 0
    var imageStore: PadMessageImageStore? = nil
    var tracksVisibleFrames = true
    var resizeMode = ConversationTextMeasurement.ResizeMode.configured
    var rowAliases: [String: String] = [:]
    var renderSessionID: String? = nil
    let dynamicTypeSize: DynamicTypeSize
    var noteSize: CGFloat = 14
    let row: (String, CGFloat) -> Row
    let composer: Composer
    let onScrollView: (UIScrollView) -> Void
    let onNearTop: (Bool, Bool, Bool) -> Void
    let onSave: (PadTimelineReadingPosition) -> Void
    let onUserInteraction: () -> Void
    let onVisibleFrames: ([String: CGRect], CGSize) -> Void

    func makeUIViewController(context: Context) -> PadNativeTimelineController<Row, Composer> {
        PadNativeTimelineController(input: self)
    }
    func updateUIViewController(_ controller: PadNativeTimelineController<Row, Composer>, context: Context) {
        controller.update(self)
    }
    static func dismantleUIViewController(_ controller: PadNativeTimelineController<Row, Composer>, coordinator: ()) {
        controller.detach()
    }
}

@MainActor
final class PadNativeTimelineController<Row: View, Composer: View>: UIViewController,
    UICollectionViewDelegate, UICollectionViewDataSourcePrefetching, ChatLayoutDelegate, PadNativeTimelinePresentationSource {
    var presentationHandle: PadNativeTimelineHandle { input.handle }
    private var input: PadNativeTimeline<Row, Composer>
    private let owner = UUID()
    private let messageRenderer = ConversationMessageRenderer(premeasureText: false)
    private lazy var rendering = PadMessageRendering(worker: messageRenderer, motion: input.handle.motion) { [weak self] in
        guard let self, !self.detached, !self.suspended, self.placed,
              !self.userScrolling, self.pendingRestore == nil else { return }
        if self.following {
            // Same-height replacements need not trigger a collection layout.
            // Reuse the coalesced post-update visibility check.
            self.publish()
            return
        }
        self.pendingRestore = self.position()
    }
    private let listPlanner = ConversationTimelinePlanner()
    private let visibilityRecovery = PadTimelineVisibilityRecovery()
    private var preparation: Task<Void, Never>?
    private var prefetch: Task<Void, Never>?
    private var detached = false
    private var intentRevision: UInt64 = 0
    private let chatLayout = CollectionViewChatLayout()
    private let collection: TimelineCollectionView
    private let composerHost: UIHostingController<Composer>?
    private var dataSource: ChatLayoutDiffableDataSource<Int, String>!
    private var versions: [String: PadNativeTimelineRowVersion] = [:]
    private var applying = false
    private var queuedInput: PadNativeTimeline<Row, Composer>?
    private var configuredWidth: CGFloat = 0
    private var needsRows = false
    private var rowsScheduled = false
    private var needsVisibleRepair = false
    private var suspended = false
    private typealias Measurement = ConversationTextMeasurement
    private var previewWorker: Measurement?
    private var previewTask: Task<Void, Never>?
    private weak var activeLane: PadTimelineLane?
    private var latestLaneWidth: CGFloat?
    private var previewGeneration: UInt64 = 0
    private var interactiveResize = false
    private var previewBlocked = false
    private var previewDeadline: ContinuousClock.Instant?
    private var resizeObservers: Set<AnyCancellable> = []
    private(set) var snapshotCount = 0
    private(set) var previewCommits = 0
    private var following = true
    private var userScrolling = false
    private var imageGeometryCommits: [@MainActor () -> Void] = []
    private var placed = false
    private var pendingRestore: PadTimelineReadingPosition?
    private var settledRestore: PadTimelineReadingPosition?
    private var resizeAnchor: PadTimelineReadingPosition?
    private var lastViewport = CGSize.zero
    private var lastInsets = UIEdgeInsets.zero
    private var updatingInsets = false
    private var layingOutContainer = false
    private var lastJumpRevision: UInt64
    private var liveInsertion: (id: String, time: CFTimeInterval)?
    private var reconciling = false
    private var publishing = false
    private var nearTop: Bool?
    private var nearTopUser = false
    private var wasUnderfilled = false
    private var reportedJump: Bool?
    private var unreadBelow = false
    private var keyboardVisible = false
    private var keyboardChanging = false
    private var keyboardObservers: Set<AnyCancellable> = []
    private static var log: Logger { Logger(subsystem: "com.corptie.mobile", category: "NativeTimeline") }

    init(input: PadNativeTimeline<Row, Composer>) {
        self.input = input
        lastJumpRevision = input.jumpRevision
        following = input.savedPosition?.followsLatest ?? true
        pendingRestore = input.savedPosition?.followsLatest == false
            ? input.savedPosition?.resolvingRowID({ input.rowAliases[$0] }) : nil
        collection = TimelineCollectionView(frame: .zero, collectionViewLayout: chatLayout)
        composerHost = Composer.self == EmptyView.self ? nil : UIHostingController(rootView: input.composer)
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
        chatLayout.delegate = self
        // Text, previews and interactive cards can resize without a data source update.
        // ChatLayout's automatic initial sizing alone keeps the first height.
        chatLayout.supportSelfSizingInvalidation = true
        chatLayout.settings.interItemSpacing = PadTimelineLayoutMetrics.rowSpacing
        chatLayout.settings.additionalInsets = UIEdgeInsets(top: PadTimelineLayoutMetrics.verticalPadding,
            left: PadTimelineLayoutMetrics.horizontalMargin, bottom: PadTimelineLayoutMetrics.bottomMessageGap,
            right: PadTimelineLayoutMetrics.horizontalMargin)
        chatLayout.keepContentAtBottomOfVisibleArea = true
        chatLayout.keepContentOffsetAtBottomOnBatchUpdates = following
        collection.backgroundColor = .clear
        collection.alwaysBounceVertical = true
        collection.contentInsetAdjustmentBehavior = .never
        collection.keyboardDismissMode = .interactive
        collection.showsVerticalScrollIndicator = false
        collection.showsHorizontalScrollIndicator = false
        collection.delegate = self
        collection.prefetchDataSource = self
        collection.accessibilityIdentifier = "conversation-timeline"
        collection.register(TimelineCell.self, forCellWithReuseIdentifier: "message")
        collection.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(collection)
        NSLayoutConstraint.activate([
            collection.topAnchor.constraint(equalTo: view.topAnchor),
            collection.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            collection.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            collection.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
        if let composerHost {
            addChild(composerHost)
            composerHost.sizingOptions = .intrinsicContentSize
            composerHost.safeAreaRegions = []
            composerHost.view.backgroundColor = .clear
            composerHost.view.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(composerHost.view)
            composerHost.didMove(toParent: self)
            view.keyboardLayoutGuide.followsUndockedKeyboard = false
            NSLayoutConstraint.activate([
                composerHost.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                composerHost.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                composerHost.view.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
            ])
        }
        dataSource = ChatLayoutDiffableDataSource(collectionView: collection) { [weak self] collection, path, id in
            guard let self else { return nil }
            guard let cell = collection.dequeueReusableCell(withReuseIdentifier: "message", for: path) as? TimelineCell else {
                return nil
            }
            let width = max(1, collection.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin)
            self.configureCell(cell, id: id, laneWidth: width)
            return cell
        }
        collection.afterLayout = { [weak self] in
            guard let self, !self.layingOutContainer else { return }
            self.reconcileLayout()
        }
        collection.allowsAnimatedLayout = { [weak self] in
            guard let self else { return false }
            return self.keyboardChanging || self.input.keyboard.isChanging
        }
        observeKeyboardPresentation()
        attachHandle()
        applyRows()
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.detached, self.input.handle.owner == self.owner else { return }
            self.input.onScrollView(self.collection)
        }
    }

    private func configureCell(_ cell: TimelineCell, id: String, laneWidth width: CGFloat) {
        cell.allowsAnimatedLayout = { [weak self] in
            guard let self else { return false }
            return self.keyboardChanging || self.input.keyboard.isChanging
        }
        if let activeLane, cell.lane === activeLane {
            finishVisiblePreview(discard: true)
        }
        let insertion = liveInsertion.flatMap { $0.id == id ? $0.time : nil }
        let context = rendering
        // A single-line note is shorter than a control. The adjacent tool
        // button owns the full touch target in its own cell.
        let minimumHeight: CGFloat? = input.versions[id]?.progress?.part == .note ? 0 : nil
        if input.resizeMode == .baseline {
            let content = input.row(id, width)
            cell.contentConfiguration = UIHostingConfiguration {
                content.frame(width: width)
                    .environment(\.padMessageRendering, context)
                    .environment(\.conversationLiveInsertionTime, insertion).id(id)
            }.margins(.all, 0).minSize(height: minimumHeight)
        } else {
            let lane = cell.bindWidth(id: id, width: width, allowsPreview: input.resizeMode == .preview)
            cell.contentConfiguration = UIHostingConfiguration {
                PadHostedRow<Row>(lane: lane) { [weak self] id, width in
                    self?.input.row(id, width)
                }
                .environment(\.padMessageRendering, context)
                .environment(\.conversationLiveInsertionTime, insertion).id(id)
            }.margins(.all, 0).minSize(height: minimumHeight)
        }
        cell.backgroundColor = .clear
        cell.clipsToBounds = false
        cell.contentView.clipsToBounds = false
    }

    func interItemSpacing(_ chatLayout: CollectionViewChatLayout, after indexPath: IndexPath) -> CGFloat? {
        guard let id = dataSource.itemIdentifier(for: indexPath) else { return nil }
        return versions[id]?.spacingAfter
    }

    func collectionView(_ collectionView: UICollectionView, prefetchItemsAt indexPaths: [IndexPath]) {
        guard let session = input.renderSessionID, !detached, !suspended else { return }
        let messages = indexPaths.prefix(4).compactMap { path -> ClientMessage? in
            guard let id = dataSource.itemIdentifier(for: path),
                  let message = versions[id]?.messages.first,
                  message.type == "agentMessage" || message.type == "userMessage" else { return nil }
            return message
        }
        prefetch?.cancel()
        let isPhone = UIDevice.current.userInterfaceIdiom == .phone
        let size = input.dynamicTypeSize
        let lane = collectionView.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin
        let noteSize = input.noteSize
        prefetch = Task(priority: .utility) { [messageRenderer] in
            await messageRenderer.prepareMessages(messages, session: session, isPhone: isPhone, size: size, lane: lane, noteSize: noteSize)
        }
    }

    func collectionView(_ collectionView: UICollectionView, cancelPrefetchingForItemsAt indexPaths: [IndexPath]) {
        prefetch?.cancel()
    }

    func collectionView(_ collectionView: UICollectionView, willDisplay cell: UICollectionViewCell,
                        forItemAt indexPath: IndexPath) {
        guard let lane = (cell as? TimelineCell)?.lane, lane !== activeLane,
              collectionView.bounds.width > 2 * PadTimelineLayoutMetrics.horizontalMargin else { return }
        lane.apply(collectionView.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin)
    }

    func collectionView(_ collectionView: UICollectionView, didEndDisplaying cell: UICollectionViewCell,
                        forItemAt indexPath: IndexPath) {
        if let activeLane, (cell as? TimelineCell)?.lane === activeLane {
            finishVisiblePreview(discard: true)
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if suspended {
            suspended = false
            composerHost?.rootView = input.composer
            if needsRows || needsVisibleRepair || configuredWidth != effectiveCollectionWidth {
                scheduleRowsForWidthChange()
            }
        }
        guard input.resizeMode != .baseline, let scene = view.window?.windowScene else { return }
        resizeObservers.removeAll()
        scene.publisher(for: \.effectiveGeometry, options: [.initial, .new])
            .map(\.isInteractivelyResizing).removeDuplicates()
            .sink { [weak self] active in self?.setInteractiveResize(active) }
            .store(in: &resizeObservers)
        NotificationCenter.default.publisher(for: UIScene.didEnterBackgroundNotification, object: scene)
            .sink { [weak self] _ in self?.setInteractiveResize(false) }
            .store(in: &resizeObservers)
        NotificationCenter.default.publisher(for: UIAccessibility.voiceOverStatusDidChangeNotification)
            .sink { [weak self] _ in self?.interruptPreview() }
            .store(in: &resizeObservers)
    }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        interruptPreview()
        previewWorker = nil
        prefetch?.cancel()
        Task { [messageRenderer] in await messageRenderer.removeAll() }
    }

    override func viewWillLayoutSubviews() {
        super.viewWillLayoutSubviews()
        layingOutContainer = true
        // Capture BEFORE the keyboard guide changes the native viewport.
        if placed && !following && !userScrolling && resizeAnchor == nil { resizeAnchor = position() }
    }
    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        layingOutContainer = false
        reconcileLayout()
        resizeAnchor = nil
    }
    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        visibilityRecovery.reset()
        if input.handle.owner == owner { input.handle.motion.end() }
        userScrolling = false
        resizeObservers.removeAll()
        interactiveResize = false
        previewDeadline = nil
        suspended = true
        prefetch?.cancel()
        if let preparation {
            preparation.cancel()
            self.preparation = nil
            applying = false
            if let queuedInput { input = queuedInput; self.queuedInput = nil }
            needsRows = true
        }
        if activeLane != nil { needsVisibleRepair = true }
        finishVisiblePreview(discard: true)
        previewWorker = nil
        save()
    }

    func update(_ next: PadNativeTimeline<Row, Composer>) {
        if keyboardChanging || next.keyboard.isChanging {
            updateContent(next)
        } else {
            UIView.performWithoutAnimation { updateContent(next) }
        }
    }

    private func updateContent(_ next: PadNativeTimeline<Row, Composer>) {
        let previous = input
        input = next
        guard isViewLoaded else { return }
        if suspended {
            queuedInput = nil
            needsRows = needsRows || previous.ids != next.ids || versions != next.versions
            return
        }
        composerHost?.rootView = next.composer
        // sizingOptions propagates actual intrinsic-size changes. Invalidating
        // again on every presentation update needlessly relayouts the timeline.
        if !following, previous.ids.last != next.ids.last {
            unreadBelow = true
        }
        if previous.ids.last != next.ids.last || previous.keyboard != next.keyboard {
            visibilityRecovery.reset()
        }
        // Keyboard visibility affects only the control, never reading intent.
        if !placed, next.ready {
            following = next.savedPosition?.followsLatest ?? true
            pendingRestore = next.savedPosition?.followsLatest == false
                ? next.savedPosition?.resolvingRowID({ next.rowAliases[$0] }) : nil
        }
        if next.jumpRevision != lastJumpRevision {
            lastJumpRevision = next.jumpRevision
            // The revision cancels a scrollbar drag; explicit intent already
            // executes synchronously through the handle, not a second writer.
        }
        if applying {
            queuedInput = next
            // Keep the source rows aligned with the current data source
            // until the previous native transaction has committed.
            input = previous
            return
        }
        if previous.ids != next.ids || versions != next.versions || (!previous.ready && next.ready) { applyRows() }
        else { reconcileLayout(); publish() }
    }

    private func attachHandle() {
        input.handle.owner = owner
        input.imageStore?.geometryOwner = owner
        input.imageStore?.commitGeometry = { [weak self] commit in
            guard let self, !self.detached else { commit(); return }
            self.imageGeometryCommits.append(commit)
            self.flushImageGeometryChanges()
        }
        input.handle.jump = { [weak self] in self?.jumpToLatest() }
        input.handle.scrollToEntry = { [weak self] id in
            guard let self else { return }
            self.visibilityRecovery.reset()
            self.interruptPreview()
            let id = PadTimelineReadingPosition.resolve(id) { self.input.rowAliases[$0] } ?? id
            self.following = false
            self.intentRevision &+= 1
            self.pendingRestore = PadTimelineReadingPosition(followsLatest: false, entryID: id, minY: 0)
            self.reconcileLayout()
        }
        input.handle.currentPosition = { [weak self] in self?.position() }
        input.handle.scrollbarInteraction = { [weak self] active in
            guard let self else { return }
            if active {
                self.beginInteraction()
                self.following = false
            } else {
                self.following = self.geometry.isAtBottom
                self.endInteraction()
            }
            self.chatLayout.keepContentOffsetAtBottomOnBatchUpdates = self.following
        }
    }

    private func flushImageGeometryChanges() {
        guard !userScrolling, !imageGeometryCommits.isEmpty else { return }
        let commits = imageGeometryCommits
        imageGeometryCommits.removeAll(keepingCapacity: true)
        if placed && !following && pendingRestore == nil { pendingRestore = position() }
        UIView.performWithoutAnimation { commits.forEach { $0() } }
        collection.setNeedsLayout()
    }

    private func applyRows() {
        guard !applying else { return }
        let width = effectiveCollectionWidth
        // Never create fixed-width card content before Auto Layout has given
        // the collection its real lane width.
        guard input.ready, width > 2 * PadTimelineLayoutMetrics.horizontalMargin else {
            needsRows = true
            return
        }
        needsRows = false
        let widthChanged = input.resizeMode == .baseline && width != configuredWidth
        let oldIDs = Set(dataSource.snapshot?.itemIdentifiers ?? [])
        let ids = input.ids, next = input.versions, previous = versions
        let planOffMain = !oldIDs.isEmpty && ids.count > 64
        let incoming = ids.suffix(2).allSatisfy { !oldIDs.contains($0) }
        let opening = !placed || (following && !userScrolling && incoming)
        let session = input.renderSessionID
        let initial: [ClientMessage]
        if opening, session != nil {
            let start = pendingRestore?.entryID.flatMap { ids.firstIndex(of: $0) } ?? max(0, ids.count - 4)
            initial = ids[start...].prefix(4).compactMap { id in
                guard let message = next[id]?.messages.first,
                      message.type == "agentMessage" || message.type == "userMessage" else { return nil }
                return message
            }
        } else {
            initial = []
        }
        let changes = planOffMain ? [] : ids.filter { oldIDs.contains($0) && (widthChanged || previous[$0] != next[$0]) }
        guard planOffMain || !initial.isEmpty else {
            commitRows(width: width, oldIDs: oldIDs, changes: changes)
            return
        }
        applying = true
        let isPhone = UIDevice.current.userInterfaceIdiom == .phone
        let size = input.dynamicTypeSize
        let lane = width - 2 * PadTimelineLayoutMetrics.horizontalMargin
        let noteSize = input.noteSize
        preparation = Task { @MainActor [weak self, listPlanner, messageRenderer] in
            var refresh = changes
            if planOffMain {
                guard let planned = try? await listPlanner.refresh(ids: ids, installed: oldIDs,
                    previous: previous, next: next, widthChanged: widthChanged) else { return }
                refresh = planned
            }
            if let session, !initial.isEmpty {
                await messageRenderer.prepareMessages(initial, session: session, isPhone: isPhone, size: size,
                                                       lane: lane, noteSize: noteSize)
            }
            guard !Task.isCancelled, let self, !self.detached else { return }
            self.preparation = nil
            self.commitRows(width: width, oldIDs: oldIDs, changes: refresh)
        }
    }

    private func commitRows(width: CGFloat, oldIDs: Set<String>, changes: [String]) {
        let widthChanged = input.resizeMode == .baseline && width != configuredWidth
        let anchor = (placed && !following && !userScrolling ? position() : nil)?
            .resolvingRowID { input.rowAliases[$0] }
        pendingRestore = pendingRestore?.resolvingRowID { input.rowAliases[$0] }
        settledRestore = settledRestore?.resolvingRowID { input.rowAliases[$0] }
        resizeAnchor = resizeAnchor?.resolvingRowID { input.rowAliases[$0] }
        let anchorRevision = intentRevision
        snapshotCount += 1
        var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
        snapshot.appendSections([0])
        snapshot.appendItems(input.ids)
        if placed, following, !userScrolling, input.ids.count >= 2,
           oldIDs.contains(input.ids[input.ids.count - 2]), let id = input.ids.last, !oldIDs.contains(id) {
            liveInsertion = (id, CACurrentMediaTime())
        } else {
            liveInsertion = nil
        }
        snapshot.reconfigureItems(changes)
        let nextVersions = input.versions
        applying = true
        chatLayout.keepContentOffsetAtBottomOnBatchUpdates = following
        // No row insertion/fade animation competing with keyboard animation.
        dataSource.apply(snapshot, animatingDifferences: false, commitAlongsideUpdates: {
            self.versions = nextVersions
            if self.configuredWidth == 0 || widthChanged { self.configuredWidth = width }
        }) { [weak self] in
            guard let self, !self.detached else { return }
            self.applying = false
            if self.intentRevision == anchorRevision, self.pendingRestore == nil,
               !self.following, !self.userScrolling {
                self.pendingRestore = anchor
            }
            self.collection.layoutIfNeeded()
            self.reconcileLayout()
            if let queued = self.queuedInput {
                self.queuedInput = nil
                self.update(queued)
            }
        }
    }

    private var geometry: PadNativeTimelineGeometry {
        PadNativeTimelineGeometry(contentHeight: collection.contentSize.height,
            viewportHeight: collection.bounds.height, topInset: collection.adjustedContentInset.top,
            bottomInset: collection.adjustedContentInset.bottom, offset: collection.contentOffset.y)
    }


    private func jumpToLatest() {
        visibilityRecovery.reset()
        interruptPreview()
        intentRevision &+= 1
        // Cancel inertia AND an active finger/scrollbar drag before taking ownership.
        collection.panGestureRecognizer.isEnabled = false
        collection.panGestureRecognizer.isEnabled = true
        collection.setContentOffset(collection.contentOffset, animated: false)
        userScrolling = false
        input.handle.motion.end()
        following = true
        unreadBelow = false
        pendingRestore = nil
        settledRestore = nil
        resizeAnchor = nil
        chatLayout.keepContentOffsetAtBottomOnBatchUpdates = true
        flushImageGeometryChanges()
        if !applying, let id = input.ids.last, let path = dataSource.indexPath(for: id) {
            // Realize the actual final cell; the layout's snapshot restoration
            // handles self-sizing, unlike an unrelated transparent SwiftUI anchor.
            reconciling = true
            chatLayout.restoreContentOffset(with: .init(indexPath: path, edge: .bottom))
            reconciling = false
        }
        reconcileLayout()
        Self.log.info("event=jump-request rows=\(self.input.ids.count) remaining=\(self.geometry.remaining)")
    }

    private func reconcileLayout() {
        guard !detached, !suspended, !reconciling, !updatingInsets else { return }
        synchronizeReadingInsets()
        if input.ready, !applying, collection.bounds.width > 2 * PadTimelineLayoutMetrics.horizontalMargin,
           needsRows || configuredWidth != effectiveCollectionWidth {
            if placed, !following, !userScrolling, pendingRestore == nil {
                pendingRestore = resizeAnchor ?? position()
            }
            scheduleRowsForWidthChange()
            return
        }
        guard !reconciling, !applying, input.ready, collection.bounds.height > 0,
              !input.ids.isEmpty else { publish(); return }
        reconciling = true
        defer {
            reconciling = false
            if let host = activeLane?.target?.host, host.hasUncoveredContent(in: visiblePart(of: host)) {
                interruptPreview()
            }
            publish()
        }
        let resized = lastViewport != collection.bounds.size || lastInsets != collection.contentInset
        lastViewport = collection.bounds.size
        lastInsets = collection.contentInset
        if !userScrolling, let anchor = pendingRestore ?? (resized && !following ? resizeAnchor : nil)
                ?? (!following && !userScrolling ? settledRestore : nil),
           let id = anchor.entryID, let path = dataSource.indexPath(for: id) {
            let attributes = chatLayout.layoutAttributesForItem(at: path)
            let desired = attributes.map {
                min(geometry.maximum, max(geometry.minimum,
                    $0.frame.minY - CGFloat(anchor.minY) - collection.adjustedContentInset.top))
            }
            if desired == nil || abs(collection.contentOffset.y - desired!) > 0.5 {
                chatLayout.restoreContentOffset(with: .init(indexPath: path, edge: .top,
                    offset: CGFloat(anchor.minY) - chatLayout.settings.additionalInsets.top))
            }
            // Self-sizing rows revealed by a prepend can finish after the
            // snapshot's completion. Keep the same anchor until a new user
            // scroll/jump owns the viewport, rather than accepting that drift.
            settledRestore = anchor
            pendingRestore = nil
            following = false
            placed = true
        } else if following && !userScrolling {
            if !placed, let id = input.ids.last, let path = dataSource.indexPath(for: id) {
                chatLayout.restoreContentOffset(with: .init(indexPath: path, edge: .bottom))
            }
            let target = geometry.maximum
            if abs(collection.contentOffset.y - target) > 0.5 {
                // Participate in the guide's system transaction; there is no
                // independent keyboard height calculation or animation timer.
                collection.bounds = CGRect(origin: CGPoint(x: 0, y: target), size: collection.bounds.size)
            }
            placed = true
        }
        chatLayout.keepContentOffsetAtBottomOnBatchUpdates = following
    }

    private func synchronizeReadingInsets() {
        // Drawing covers the whole lane. Only the readable rectangle excludes
        // floating chrome; cells remain realized underneath the glass.
        // Never subtract sibling frames midway through an Auto Layout pass.
        let bottom = composerHost.map { max(0, view.bounds.maxY - view.keyboardLayoutGuide.layoutFrame.minY + $0.view.bounds.height) } ?? 0
        // ChatLayout already includes the resting gap after the last cell.
        let extra = max(0, input.bottomOverlayHeight - chatLayout.settings.additionalInsets.bottom)
        let insets = UIEdgeInsets(top: input.topOverlayHeight, left: 0, bottom: bottom + extra, right: 0)
        guard insets != collection.contentInset else { return }
        updatingInsets = true
        defer { updatingInsets = false }
        collection.contentInset = insets
        // Chrome/insets change the reading rectangle, not message sizes.
        // A blanket invalidation discards ChatLayout's measured heights. When
        // a keyboard later exposes those rows, estimates get corrected inside
        // its animation and move cell positions independently of the viewport.
        let context = ChatLayoutInvalidationContext()
        context.invalidateLayoutMetrics = false
        chatLayout.invalidateLayout(with: context)
        collection.layoutIfNeeded()
    }

    private func observeKeyboardPresentation() {
        // Notifications inform control visibility only. The system guide still
        // owns all layout and animation; never infer visibility from its resting
        // safe-area rectangle in a nested SwiftUI host.
        for (name, changing) in [(UIResponder.keyboardWillChangeFrameNotification, true),
                                 (UIResponder.keyboardDidChangeFrameNotification, false)] {
            // Receive UIKit's main-thread notification without delaying the
            // presentation gate. No keyboard layout mutation occurs here.
            let observer = NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] notification in
                    guard let frame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
                    MainActor.assumeIsolated {
                        guard let self, !self.detached, let window = self.view.window else { return }
                        let local = window.convert(frame, from: window.screen.coordinateSpace)
                        self.keyboardVisible = PadNativeTimelineGeometry.keyboardIntersectsWindow(
                            frame: local, bounds: window.bounds)
                        self.keyboardChanging = changing
                        self.publish()
                    }
                }
            AnyCancellable { NotificationCenter.default.removeObserver(observer) }
                .store(in: &keyboardObservers)
        }
    }

    private func scheduleRowsForWidthChange() {
        guard !rowsScheduled else { return }
        rowsScheduled = true
        // Do not mutate the data source from inside UICollectionView.layoutSubviews.
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.detached else { return }
            self.rowsScheduled = false
            guard !self.applying, !self.suspended else { return }
            if self.needsRows || self.input.resizeMode == .baseline {
                self.applyRows()
            } else {
                self.applyVisibleWidth()
            }
        }
    }

    private var effectiveCollectionWidth: CGFloat {
        let width = collection.bounds.width
        return input.resizeMode == .baseline ? width.rounded(.down) : width
    }

    private func visiblePart(of host: UIView) -> CGRect {
        host.convert(collection.bounds, from: collection).intersection(host.bounds)
    }

    // A scene transition is a permission to sample, not a layout proposal.
    // A rotation or a keyboard resize never starts a repeating clock.
    func setInteractiveResize(_ active: Bool) {
        guard input.resizeMode != .baseline, active != interactiveResize, !detached else { return }
        interactiveResize = active
        previewBlocked = false
        if !active {
            finishVisiblePreview()
            previewWorker = nil
            previewDeadline = nil
        }
    }

    private func interruptPreview() {
        if interactiveResize { previewBlocked = true }
        if activeLane != nil || previewTask != nil { finishVisiblePreview(forInput: true) }
    }

    private func finishVisiblePreview(discard: Bool = false, forInput: Bool = false) {
        previewGeneration &+= 1
        previewTask?.cancel()
        previewTask = nil
        latestLaneWidth = nil
        guard let lane = activeLane else { return }
        activeLane = nil
        let width = collection.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin
        let update = !discard && !detached && !suspended && width > 0 && lane.width != width
        // Geometry-only rows have no layer host, but they still own a deferred lane width.
        let host = lane.target?.host
        let wasPresenting = host?.isPresenting == true
        let hadTemporarySize = lane.usingTemporarySize
        if hadTemporarySize || discard {
            lane.target?.clearMeasuredSize()
            lane.usingTemporarySize = false
        }
        host?.finish(discard: discard || (update && !forInput))
        if update { lane.apply(width) }
        if !discard && !detached && (update || wasPresenting || hadTemporarySize) { collection.setNeedsLayout() }
    }

    private func applyVisibleWidth() {
        let width = effectiveCollectionWidth
        let laneWidth = width - 2 * PadTimelineLayoutMetrics.horizontalMargin
        guard laneWidth > 0, !detached else { return }
        guard needsVisibleRepair || configuredWidth != width else { reconcileLayout(); return }
        needsVisibleRepair = false
        configuredWidth = width
        let canSample = interactiveResize && !previewBlocked && !userScrolling && !keyboardChanging &&
            !input.keyboard.isChanging && input.handle.owner == owner
        let textWidth = canSample ? PadMessageLayout.fullLaneTextWidth(laneWidth) : 0
        var selected: PadTimelineLane?
        var visibleHeight: CGFloat = 0
        // The selected row keeps its last accepted width while the worker runs.
        // Every other visible row can accept the new lane immediately.
        for cell in collection.visibleCells {
            guard let lane = (cell as? TimelineCell)?.lane else { continue }
            if canSample, let target = lane.target, activeLane == nil || activeLane === lane,
               PadMessageLayout.fullLaneTextWidth(lane.width) != textWidth, target.canPrepare,
               let surface = target.surface {
                let height = visiblePart(of: surface).height
                if height > visibleHeight {
                    selected?.apply(laneWidth)
                    selected = lane
                    visibleHeight = height
                    continue
                }
            }
            lane.apply(laneWidth)
        }
        if let lane = selected {
            if previewDeadline == nil {
                // One discrete width change must never pay for a preview.
                lane.apply(laneWidth)
                previewDeadline = .now.advanced(by: Measurement.PreviewPolicy.interval)
            } else {
                activeLane = lane
                latestLaneWidth = laneWidth
                if let host = lane.target?.host, host.onInput == nil {
                    host.onInput = { [weak self] in self?.interruptPreview() }
                    host.onInstall = { [weak self] in self?.previewCommits += 1 }
                }
                schedulePreview()
            }
        } else if activeLane != nil || previewTask != nil {
            finishVisiblePreview()
        }
        collection.setNeedsLayout()
        reconcileLayout()
    }

    private struct PreviewSample {
        let request: Measurement.Request
        let preview: Measurement.PreviewRequest?
        let key: PadMessageLayout.MeasurementKey
        let laneWidth: CGFloat
        weak var target: PadMessageText.Coordinator?
        let revision: UInt64
        let hostRevision: UInt64?
        let oldLine: CGFloat?
    }

    private func prepareVisiblePreview() -> PreviewSample? {
        guard let lane = activeLane, let target = lane.target, let surface = target.surface,
              let native = target.native, let width = latestLaneWidth,
              !detached, !suspended, interactiveResize, !previewBlocked, !applying, !userScrolling,
              !keyboardChanging, !input.keyboard.isChanging, input.handle.owner == owner,
              target.canPrepare else { return nil }
        let visible = visiblePart(of: surface)
        let bodyWidth = PadMessageLayout.fullLaneTextWidth(width)
        guard !visible.isEmpty, bodyWidth != PadMessageLayout.fullLaneTextWidth(lane.width) else { return nil }
        let key = PadMessageLayout.MeasurementKey(width: bodyWidth, view: native)
        guard let source = target.prepareMeasurement(key: key) else { return nil }
        let placement = target.placement(visible: visible, followsLatest: following)
        let preview: Measurement.PreviewRequest?
        var character: Int?
        if let placement, let host = target.host, lane.allowsPreview,
           Measurement.PreviewPolicy.allocation(width: bodyWidth, height: visible.height, scale: key.displayScale) != nil {
            preview = Measurement.PreviewRequest(index: 0, placement: placement.0,
                viewportHeight: collection.bounds.height, scale: key.displayScale, traits: host.traitCollection)
        } else {
            preview = nil
            if let placement, case .line(let index, _) = placement.0 { character = index }
        }
        let request = Measurement.Request(source, width: bodyWidth, lineAnchor: character)
        return PreviewSample(request: request, preview: preview, key: key, laneWidth: width, target: target,
                             revision: target.revision, hostRevision: target.host?.revision, oldLine: placement?.1)
    }

    private func schedulePreview() {
        guard previewTask == nil, latestLaneWidth != nil else { return }
        let generation = previewGeneration
        let deadline = previewDeadline
        previewTask = Task(priority: .userInitiated) { [weak self] in
            if let deadline, deadline > .now {
                do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            }
            guard !Task.isCancelled, self?.previewGeneration == generation else { return }
            guard let sample = self?.prepareVisiblePreview() else {
                self?.finishVisiblePreview()
                return
            }
            self?.latestLaneWidth = nil
            self?.previewDeadline = .now.advanced(by: Measurement.PreviewPolicy.interval)
            let worker = self?.previewWorker ?? Measurement()
            self?.previewWorker = worker
            let result = await worker.layoutBatch([sample.request], preview: sample.preview)
            guard !Task.isCancelled, let self, self.previewGeneration == generation else { return }
            self.previewTask = nil
            self.commitVisiblePreview(result, sample: sample)
        }
    }

    private func commitVisiblePreview(_ result: Measurement.BatchResult?, sample: PreviewSample) {
        guard interactiveResize, !previewBlocked, !userScrolling, !detached, !applying, !suspended,
              !keyboardChanging, !input.keyboard.isChanging, input.handle.owner == owner,
              let lane = activeLane, let target = lane.target, target === sample.target,
              target.revision == sample.revision, target.host?.revision == sample.hostRevision,
              target.canPrepare, let surface = target.surface, !visiblePart(of: surface).isEmpty,
              let result, let height = result.heights.first else {
            finishVisiblePreview()
            return
        }
        let actualWidth = collection.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin
        let latest = PadMessageLayout.fullLaneTextWidth(actualWidth)
        let displayed = PadMessageLayout.fullLaneTextWidth(lane.width)
        let size = CGSize(width: sample.request.width, height: height)
        guard Measurement.PreviewPolicy.accepts(width: size.width, displayed: displayed, latest: latest) else {
            if latest == displayed { finishVisiblePreview() }
            else { latestLaneWidth = actualWidth; schedulePreview() }
            return
        }
        guard target.acceptMeasuredSize(size, key: sample.key) else {
            finishVisiblePreview()
            return
        }
        lane.usingTemporarySize = true
        if !following, let oldLine = sample.oldLine, let newLine = result.linePosition?.top,
           let anchor = pendingRestore ?? settledRestore ?? position(), anchor.entryID == lane.id {
            pendingRestore = .init(followsLatest: false, entryID: lane.id,
                minY: anchor.minY - Double(newLine - oldLine), updatedAt: anchor.updatedAt)
        }
        // Publish the exact size before SwiftUI can ask the native view for the new width.
        // A failed raster does not invalidate the TextKit result.
        if let host = target.host, case .ready(let band) = result.preview,
           band.size == size, band.scale == sample.key.displayScale {
            host.stage(band)
        } else if let host = target.host, host.isPresenting {
            host.finish(discard: true)
        }
        lane.apply(latest == size.width ? actualWidth : sample.laneWidth)
        collection.setNeedsLayout()
        latestLaneWidth = latest == size.width ? nil : actualWidth
        schedulePreview()
    }

    private func position() -> PadTimelineReadingPosition? {
        guard placed, pendingRestore == nil else { return nil }
        if following { return .init(followsLatest: true, entryID: nil, minY: 0) }
        let paths = collection.indexPathsForVisibleItems.sorted()
        guard let path = paths.first(where: {
            dataSource.itemIdentifier(for: $0) != "__history__"
                && chatLayout.layoutAttributesForItem(at: $0)?.frame.intersects(chatLayout.visibleBounds) == true
        }),
              let id = dataSource.itemIdentifier(for: path),
              let attributes = chatLayout.layoutAttributesForItem(at: path) else { return nil }
        return .init(followsLatest: false, entryID: id,
            minY: Double(attributes.frame.minY - chatLayout.visibleBounds.minY))
    }

    private func save() { if let value = position() { input.onSave(value) } }

    private var canCheckVisibility: Bool {
        placed && input.ready && !detached && !suspended && !applying && !rowsScheduled &&
            !userScrolling && !interactiveResize && !keyboardChanging && !input.keyboard.isChanging &&
            !collection.isTracking && !collection.isDragging && !collection.isDecelerating &&
            collection.window != nil && !chatLayout.visibleBounds.isEmpty &&
            input.handle.owner == owner && input.ids.last.map { $0 != "__history__" } == true
    }

    private var hasVisibleMessage: Bool {
        let viewport = chatLayout.visibleBounds
        // Streaming usually touches just the last cell. A prefetched cell
        // outside the window is not evidence of a visible message.
        if following, !input.ids.isEmpty,
           let tail = collection.cellForItem(at: IndexPath(item: input.ids.count - 1, section: 0)),
           tail.window != nil, !tail.isHidden, tail.alpha > 0,
           PadTimelineVisibilityRecovery.isVisible(tail.frame, in: viewport) { return true }
        return collection.visibleCells.contains { cell in
            guard !cell.isHidden, cell.alpha > 0, PadTimelineVisibilityRecovery.isVisible(cell.frame, in: viewport),
                  let path = collection.indexPath(for: cell) else { return false }
            return path.item > 0 || input.ids.first != "__history__"
        }
    }

    private func checkVisibility() {
        guard canCheckVisibility else { return }
        if hasVisibleMessage {
            visibilityRecovery.reset()
            return
        }
        visibilityRecovery.schedule { [weak self] attempt in
            guard let self, self.canCheckVisibility, !self.hasVisibleMessage else { return false }
            // Re-query layout attributes without dropping measured heights or
            // asking the data source to reload any rows.
            if self.following, let id = self.input.ids.last, let path = self.dataSource.indexPath(for: id) {
                self.reconciling = true
                self.chatLayout.restoreContentOffset(with: .init(indexPath: path, edge: .bottom))
                self.reconciling = false
                self.reconcileLayout()
            } else {
                let context = ChatLayoutInvalidationContext()
                context.invalidateLayoutMetrics = false
                self.chatLayout.invalidateLayout(with: context)
                self.collection.setNeedsLayout()
            }
            Self.log.info("event=missing-rows-repair retry=\(attempt == .retry) following=\(self.following)")
            return true
        }
    }

    private func publish() {
        guard !publishing else { return }
        publishing = true
        // Coalesce SwiftUI presentation updates outside UIKit's layout callback.
        // Offsets/frames stay native; only Boolean transitions enter SwiftUI.
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.detached, self.input.handle.owner == self.owner else { return }
            self.publishing = false
            if self.suspended || (!self.userScrolling && self.rowsScheduled && self.input.resizeMode != .baseline) { return }
            self.checkVisibility()
            if self.input.handle.hasNewMessagesBelow != self.unreadBelow {
                self.input.handle.hasNewMessagesBelow = self.unreadBelow
            }
            let show = self.placed && self.geometry.showsJump(hasMessages: self.input.ids.contains { $0 != "__history__" },
                keyboardVisible: self.keyboardVisible || self.input.keyboard.isVisible,
                keyboardChanging: self.keyboardChanging || self.input.keyboard.isChanging)
            if self.reportedJump != show {
                self.reportedJump = show
                self.input.handle.showsJump = show
                Self.log.info("event=jump-presentation show=\(show) remaining=\(self.geometry.remaining) keyboardVisible=\(self.keyboardVisible) keyboardChanging=\(self.keyboardChanging)")
            }
            let top = self.placed && self.geometry.offset <= self.geometry.minimum + 80
            let underfilled = self.placed && self.geometry.maximum <= self.geometry.minimum + 0.5
            if self.nearTop != top || self.nearTopUser != self.userScrolling || self.wasUnderfilled != underfilled {
                self.nearTop = top
                self.nearTopUser = self.userScrolling
                self.wasUnderfilled = underfilled
                self.input.onNearTop(top, self.userScrolling, underfilled)
            }
            let composerHeight = self.composerHost.map { max(0, self.view.bounds.maxY - $0.view.frame.minY) } ?? 0
            if abs(self.input.handle.composerHeight - composerHeight) > 0.5 {
                self.input.handle.composerHeight = composerHeight
            }
            guard self.input.tracksVisibleFrames else { return }
            var frames: [String: CGRect] = [:]
            for path in self.collection.indexPathsForVisibleItems {
                guard let id = self.dataSource.itemIdentifier(for: path),
                      let attributes = self.chatLayout.layoutAttributesForItem(at: path) else { continue }
                frames[id] = attributes.frame.offsetBy(dx: -self.collection.contentOffset.x,
                    dy: -self.collection.contentOffset.y)
            }
            self.input.onVisibleFrames(frames, self.collection.bounds.size)
        }
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        beginInteraction()
    }
    private func beginInteraction() {
        visibilityRecovery.reset()
        interruptPreview()
        intentRevision &+= 1
        let first = input.ids.first { $0 != "__history__" }
        input.handle.motion.begin(firstRowID: first)
        if first != nil { placed = true }
        input.onUserInteraction()
        userScrolling = true
        pendingRestore = nil
        settledRestore = nil
        resizeAnchor = nil
    }
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if userScrolling && !keyboardChanging && !input.keyboard.isChanging && !reconciling && !updatingInsets {
            following = geometry.isAtBottom
            if following { unreadBelow = false }
            chatLayout.keepContentOffsetAtBottomOnBatchUpdates = following
        }
        publish()
    }
    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { endInteraction() }
    }
    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { endInteraction() }
    private func endInteraction() {
        userScrolling = false
        input.handle.motion.end()
        flushImageGeometryChanges()
        reconcileLayout()
        save()
    }

    func detach() {
        visibilityRecovery.reset()
        save()
        detached = true
        preparation?.cancel()
        prefetch?.cancel()
        collection.prefetchDataSource = nil
        resizeObservers.removeAll()
        finishVisiblePreview(discard: true)
        previewWorker = nil
        keyboardObservers.removeAll()
        collection.afterLayout = nil
        collection.allowsAnimatedLayout = nil
        collection.delegate = nil
        if input.imageStore?.geometryOwner == owner {
            input.imageStore?.commitGeometry = nil; input.imageStore?.geometryOwner = nil
        }
        let commits = imageGeometryCommits
        imageGeometryCommits.removeAll()
        commits.forEach { $0() }
        if input.handle.owner == owner {
            input.handle.motion.end()
            input.handle.owner = nil
            input.handle.jump = nil
            input.handle.scrollToEntry = nil
            input.handle.currentPosition = nil
            input.handle.scrollbarInteraction = nil
        }
    }
}


/// Native post-layout callback, not an offset observer rebuilding the page.
@MainActor private final class TimelineCollectionView: UICollectionView {
    var afterLayout: (() -> Void)?
    var allowsAnimatedLayout: (() -> Bool)?
    override func layoutSubviews() {
        if allowsAnimatedLayout?() == true {
            // Keep UIKit's system keyboard transaction intact.
            super.layoutSubviews()
            afterLayout?()
        } else {
            // Self-sizing corrections are geometry, not a visual transition.
            // Suppress cell frame animations only, not UIScrollView's native
            // dragging, deceleration or whole-list rubber-band movement.
            UIView.performWithoutAnimation {
                super.layoutSubviews()
                afterLayout?()
            }
        }
    }
}

/// UIKit applies attributes outside layoutSubviews too. Prevent an ambient
/// UIView transaction from interpolating different rows' positions/heights.
@MainActor private final class TimelineCell: UICollectionViewCell {
    private(set) var lane: PadTimelineLane?

    func bindWidth(id: String, width: CGFloat, allowsPreview: Bool) -> PadTimelineLane {
        if let lane, lane.id == id, lane.allowsPreview == allowsPreview {
            lane.apply(width)
            return lane
        }
        lane?.target?.unbind()
        let next = PadTimelineLane(id: id, width: width, allowsPreview: allowsPreview)
        lane = next
        return next
    }

    override func prepareForReuse() {
        lane?.target?.unbind()
        lane = nil
        super.prepareForReuse()
    }

    var allowsAnimatedLayout: (() -> Bool)?
    override func action(for layer: CALayer, forKey event: String) -> (any CAAction)? {
        if layer === self.layer, (event == "position" || event == "bounds"),
           allowsAnimatedLayout?() != true {
            return NSNull()
        }
        return super.action(for: layer, forKey: event)
    }
}
