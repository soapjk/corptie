import AppKit
import Observation
import SwiftUI

/// Independent hosts joined by system edge constraints. Only the flexible
/// viewport consumes remaining height; accessory content never follows its layout.
struct ConversationRegionStack<Content: View, Accessory: View>: NSViewRepresentable {
    @Environment(\.self) private var environment
    var accessoryAtTop = false
    var accessoryHeight: CGFloat? = nil
    var accessoryOverlap: CGFloat = 0
    var contentTrailingInset: CGFloat = 0
    var floating: AnyView? = nil
    /// Part of the floating dock that is a transparent, centred control: the
    /// transcript may scroll underneath it instead of reserving blank rows.
    var floatingClearanceInset: CGFloat = 0
    @ViewBuilder var content: () -> Content
    @ViewBuilder var accessory: () -> Accessory

    private func accessoryRoot(_ environment: EnvironmentValues) -> AnyView {
        AnyView(accessory()
            .frame(maxWidth: .infinity, maxHeight: accessoryAtTop ? .infinity : nil, alignment: .topLeading)
            .environment(\.self, environment))
    }

    func makeNSView(context: Context) -> ConversationRegionContainer<AnyView, AnyView> {
        ConversationRegionContainer(content: AnyView(content().environment(\.self, environment)), accessory: accessoryRoot(environment),
            atTop: accessoryAtTop, height: accessoryHeight, overlap: accessoryOverlap, contentTrailingInset: contentTrailingInset,
            floatingClearanceInset: floatingClearanceInset,
            floating: self.floating.map { AnyView($0.environment(\.self, environment)) })
    }
    func updateNSView(_ view: ConversationRegionContainer<AnyView, AnyView>, context: Context) {
        // `AnyView` erases structure, so replacing either root rebuilds the
        // transcript tree instead of diffing it. Keep only the newest roots
        // while AppKit moves the viewport edges.
        let environment = self.environment
        view.setContentTrailingInset(contentTrailingInset)
        view.applyRoots(content: AnyView(self.content().environment(\.self, environment)),
                        accessory: self.accessoryRoot(environment),
                        overlap: accessoryOverlap, floatingClearanceInset: floatingClearanceInset, floating: self.floating.map { AnyView($0.environment(\.self, environment)) })
    }
    static func dismantleNSView(_ view: ConversationRegionContainer<AnyView, AnyView>, coordinator: ()) {
        view.discardPendingRoots()
    }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: ConversationRegionContainer<AnyView, AnyView>, context: Context) -> CGSize? {
        CGSize(width: proposal.width ?? 1000, height: proposal.height ?? 700)
    }
}

@MainActor protocol ConversationFloatingRegion: AnyObject {
    var floatingRegionClearance: CGFloat? { get }
    var floatingClearanceDidLayout: ((CGFloat) -> Void)? { get set }
}

@MainActor @Observable
final class ConversationAccessoryWidth {
    var value: CGFloat?
    @ObservationIgnored fileprivate(set) var rootGeneration = 0
}

/// AppKit measures an intrinsic height with an unspecified width proposal.
/// Only this layout modifier observes the placement width used for that measurement.
private struct ConversationAccessoryWidthFrame: ViewModifier {
    let proposal: ConversationAccessoryWidth?

    func body(content: Content) -> some View {
        content.frame(width: proposal?.value, alignment: .topLeading)
    }
}

struct ConversationWidthBoundRoot<Content: View>: View {
    var content: Content
    let proposal: ConversationAccessoryWidth?
    init(content: Content, proposal: ConversationAccessoryWidth?) {
        self.content = content
        self.proposal = proposal
        proposal?.rootGeneration += 1
    }
    var body: some View { content.modifier(ConversationAccessoryWidthFrame(proposal: proposal)) }
}

final class ConversationWidthBoundHost<Content: View>: NSHostingView<ConversationWidthBoundRoot<Content>> {
    var contentRoot: Content {
        get { rootView.content }
        set { rootView = .init(content: newValue, proposal: rootView.proposal) }
    }

    init(content: Content, measuresIntrinsicHeight: Bool) {
        super.init(rootView: .init(content: content, proposal: measuresIntrinsicHeight ? .init() : nil))
    }
    required init(rootView: ConversationWidthBoundRoot<Content>) {
        super.init(rootView: rootView)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        // Fixed-height headers already receive their placement width from
        // AppKit. Only an intrinsic-height accessory needs a width proposal
        // for the separate ideal-height measurement.
        guard let proposal = rootView.proposal, newSize.width.isFinite else { return }
        let width = max(0, newSize.width)
        guard proposal.value != width else { return }
        proposal.value = width
        invalidateIntrinsicContentSize()
    }
}

final class ConversationRegionContainer<Content: View, Accessory: View>: NSView, ConversationFloatingRegion {
    let content: NSHostingView<Content>
    let accessory: ConversationWidthBoundHost<Accessory>
    let floatingHost: ConversationFloatingHost
    private var pendingFloating: AnyView?
    private var pendingFloatingClearanceInset: CGFloat?
    private var hasFloating = false
    /// Only the opaque rows need reserved transcript space. The transparent
    /// jump-control slot floats over message text; reserving it produces a
    /// blank white band that clips the last visible line above the composer.
    var floatingRegionClearance: CGFloat? {
        // A shared transcript-to-composer gap, independent of the last message kind.
        hasFloating ? max(0, floatingHost.frame.height - floatingClearanceInset) + 16 : nil
    }
    var floatingClearanceDidLayout: ((CGFloat) -> Void)?
    private var lastPublishedClearance: CGFloat?
    private func publishFloatingClearance() {
        guard let height = floatingRegionClearance,
              lastPublishedClearance != height else { return }
        lastPublishedClearance = height
        floatingClearanceDidLayout?(height)
    }
    private var contentBottom: NSLayoutConstraint?
    private var contentTrailing: NSLayoutConstraint?
    /// `NSWindow.inLiveResize` is not settable outside AppKit; tests drive the
    /// same branch through this seam.
    var liveResizeOverride: Bool?
    private var holdsRootUpdates: Bool { liveResizeOverride ?? ConsoleNativeSplitView.isResizing(self) }
    private var pendingContent: (() -> Content)?
    private var pendingAccessory: (() -> Accessory)?
    private var observesLiveResizeEnd = false
    private var floatingClearanceInset: CGFloat
    private(set) var rootCommitCount = 0
    var hasPendingRoots: Bool { pendingContent != nil || pendingAccessory != nil }
    init(content: Content, accessory: Accessory, atTop: Bool, height: CGFloat?, overlap: CGFloat = 0,
         contentTrailingInset: CGFloat = 0,
         floatingClearanceInset: CGFloat = 0, floating: AnyView? = nil) {
        self.floatingClearanceInset = floatingClearanceInset
        self.content = NSHostingView(rootView: content)
        self.accessory = ConversationWidthBoundHost(content: accessory, measuresIntrinsicHeight: height == nil)
        floatingHost = ConversationFloatingHost(rootView: floating ?? AnyView(EmptyView().frame(height: 0)))
        hasFloating = floating != nil
        floatingHost.isHidden = floating == nil
        super.init(frame: .zero)
        self.content.sizingOptions = []
        self.accessory.sizingOptions = height == nil ? [.intrinsicContentSize] : []
        // The fixed-header page contains the transcript and editor in one
        // host. Keep the editor on the bottom edge as the viewport changes.
        // Intrinsic-height stacks must still measure at their actual width.
        let viewport: NSView = atTop && height != nil
            ? WindowResizeViewport(hostedView: self.content, pinnedTo: .bottom) : self.content
        for host in [viewport, self.accessory as NSView, floatingHost as NSView] {
            host.translatesAutoresizingMaskIntoConstraints = false
            addSubview(host)
            let trailing = host.trailingAnchor.constraint(equalTo: trailingAnchor)
            if host === viewport {
                contentTrailing = trailing
                setContentTrailingInset(contentTrailingInset)
            }
            NSLayoutConstraint.activate([host.leadingAnchor.constraint(equalTo: leadingAnchor), trailing])
        }
        floatingHost.didResize = { [weak self] in self?.publishFloatingClearance() }
        floatingHost.safeAreaRegions = []
        floatingHost.sizingOptions = [.intrinsicContentSize]
        floatingHost.setContentHuggingPriority(.required, for: .vertical)
        floatingHost.setContentCompressionResistancePriority(.required, for: .vertical)
        floatingHost.bottomAnchor.constraint(equalTo: self.accessory.topAnchor).isActive = true
        self.content.safeAreaRegions = []
        self.accessory.safeAreaRegions = []
        self.accessory.setContentHuggingPriority(.required, for: .vertical)
        self.accessory.setContentCompressionResistancePriority(.required, for: .vertical)
        if let height { self.accessory.heightAnchor.constraint(equalToConstant: height).isActive = true }
        if atTop {
            NSLayoutConstraint.activate([
                self.accessory.topAnchor.constraint(equalTo: topAnchor),
                viewport.topAnchor.constraint(equalTo: self.accessory.bottomAnchor),
                viewport.bottomAnchor.constraint(equalTo: bottomAnchor)
            ])
        } else {
            let bottom = self.content.bottomAnchor.constraint(equalTo: self.accessory.topAnchor, constant: max(0, overlap))
            contentBottom = bottom
            NSLayoutConstraint.activate([
                self.content.topAnchor.constraint(equalTo: topAnchor), bottom,
                self.accessory.bottomAnchor.constraint(equalTo: bottomAnchor)
            ])
        }
        viewport.heightAnchor.constraint(greaterThanOrEqualToConstant: 0).isActive = true
    }

    func setContentTrailingInset(_ inset: CGFloat) {
        let value = -max(0, inset)
        if contentTrailing?.constant != value { contentTrailing?.constant = value }
    }

    /// A fixed quick-message strip may overlap the transcript. AppKit maintains
    /// these edges; there is no resize callback or geometry state feedback.
    func setAccessoryOverlap(_ overlap: CGFloat) {
        let value = max(0, overlap)
        if contentBottom?.constant != value { contentBottom?.constant = value }
    }

    /// Coalesce model replacements independently of the viewport's geometry.
    func applyRoots(content: @autoclosure @escaping () -> Content, accessory: @autoclosure @escaping () -> Accessory, overlap: CGFloat, floatingClearanceInset: CGFloat? = nil, floating: AnyView? = nil) {
        setAccessoryOverlap(overlap)
        guard holdsRootUpdates else {
            discardPendingRoots()
            if let floatingClearanceInset { self.floatingClearanceInset = floatingClearanceInset }
            commitRoots(content: content(), accessory: accessory(), floating: floating)
            return
        }
        pendingContent = content
        pendingAccessory = accessory
        pendingFloating = floating
        pendingFloatingClearanceInset = floatingClearanceInset
        guard !observesLiveResizeEnd, let window else { return }
        for name in [NSWindow.didEndLiveResizeNotification, ConsoleNativeSplitView.didEndDividerTracking] {
            NotificationCenter.default.addObserver(self, selector: #selector(liveResizeDidEnd),
                name: name, object: window)
        }
        observesLiveResizeEnd = true
    }

    @objc private func liveResizeDidEnd() {
        commitPendingRoots()
    }

    func commitPendingRoots() {
        guard let content = pendingContent, let accessory = pendingAccessory else {
            discardPendingRoots()
            return
        }
        let floating = pendingFloating
        if let inset = pendingFloatingClearanceInset { floatingClearanceInset = inset }
        discardPendingRoots()
        commitRoots(content: content(), accessory: accessory(), floating: floating)
    }

    func discardPendingRoots() {
        if observesLiveResizeEnd {
            for name in [NSWindow.didEndLiveResizeNotification, ConsoleNativeSplitView.didEndDividerTracking] {
                NotificationCenter.default.removeObserver(self, name: name, object: nil)
            }
            observesLiveResizeEnd = false
        }
        pendingContent = nil
        pendingAccessory = nil
        pendingFloating = nil
        pendingFloatingClearanceInset = nil
    }

    private func commitRoots(content: Content, accessory: Accessory, floating: AnyView? = nil) {
        if let floating {
            floatingHost.rootView = floating
        } else if hasFloating {
            floatingHost.rootView = AnyView(EmptyView().frame(height: 0))
        }
        hasFloating = floating != nil
        floatingHost.isHidden = !hasFloating
        self.content.rootView = content
        self.accessory.contentRoot = accessory
        rootCommitCount += 1
    }
    required init?(coder: NSCoder) { fatalError() }
    override func layout() {
        super.layout()
        // Floating controls can change height without resizing the viewport.
        // Publish only the native frame, after sibling constraints have settled.
        publishFloatingClearance()
    }
    override var intrinsicContentSize: NSSize { NSSize(width: NSView.noIntrinsicMetric, height: NSView.noIntrinsicMetric) }
}

/// Height changes inside SwiftUI do not necessarily lay out the native parent.
/// Observe the final native frame directly, without writing measurement state.
final class ConversationFloatingHost: NSHostingView<AnyView> {
    var didResize: (() -> Void)?
    override func setFrameSize(_ newSize: NSSize) {
        let previousHeight = frame.height
        super.setFrameSize(newSize)
        if previousHeight != frame.height { didResize?() }
    }
}
