import Foundation
import Observation
import CorptieClientCore
import CorptieClientSecurity
import CorptieConversation
import OSLog

enum PadConversationReadOperation: String {
    case messages = "加载消息"
    case history = "加载历史消息"
    case composer = "加载模型设置"
    case updateComposer = "更新模型设置"
}

enum PadPhoneNavigationLayout {
    /// Move into the surplus safe area, but never place a control closer than
    /// 18pt to the physical bottom. No overlap on devices without that surplus.
    static func bottomOverlap(safeArea: CGFloat) -> CGFloat {
        guard safeArea.isFinite else { return 0 }
        return min(16, max(0, safeArea - 18))
    }
}

/// A server can be reached by several paths. Its Cloud registration, address
/// and the paired client's device ID are not workspace identities.
struct PadWorkspaceDevice: Identifiable, Equatable, Sendable {
    enum Route: Equatable, Sendable {
        case current
        case cloud(UUID)
        case paired(serverID: String, fallback: ClientSharedHost?)
        case relay(ClientSharedHost)
    }
    let id: String
    let name: String
    let route: Route

    static func key(_ serverID: String) -> String {
        UUID(uuidString: serverID)?.uuidString.lowercased() ?? serverID
    }

    var canOpenSessions: Bool {
        if case .relay(let host) = route { return host.canOperate }
        return true
    }
    var relayGrant: ClientSharedHost? {
        switch route {
        case .current, .cloud: nil
        case .paired(_, let fallback): fallback
        case .relay(let host): host
        }
    }

    @MainActor func routeIcons(using connection: PadConnection, hasCloud: Bool) -> [DeviceConnectionRoute] {
        switch route {
        case .current: return [connection.connectedCloudMacID == nil ? .lan : .cloud]
        case .paired(_, let fallback):
            var routes: [DeviceConnectionRoute] = [.lan]
            if hasCloud { routes.append(.cloud) }
            if fallback != nil { routes.append(.relay) }
            return routes
        case .cloud: return [.cloud]
        case .relay: return [.relay]
        }
    }

    /// A page cursor belongs to one host, route, grant and inventory.
    func sessionPageKey(gateway: String, archived: Bool) -> [String] {
        var parts = [gateway, id, name, String(archived)]
        let grant: ClientSharedHost?
        switch route {
        case .current: return parts + ["current"]
        case .cloud(let id): return parts + ["cloud", id.uuidString]
        case .paired(let serverID, let fallback):
            parts += ["paired", serverID]
            grant = fallback
        case .relay(let host):
            parts.append("relay")
            grant = host
        }
        if let grant { parts += [grant.scope ?? "", grant.principalId?.uuidString ?? "", grant.connectionId ?? ""] }
        return parts
    }

    static func directory(serverID: String, name: String, paired: [String: String],
                          shared: [ClientSharedHost], cloud: [Self] = []) -> [Self] {
        let current = key(serverID)
        var result: [Self] = []
        var seen: Set<String> = [current]
        if !current.isEmpty { result.append(Self(id: current, name: name, route: .current)) }
        for host in cloud where seen.insert(host.id).inserted { result.append(host) }
        let relays = Dictionary(shared.map { ($0.id.uuidString.lowercased(), $0) },
                                uniquingKeysWith: { first, _ in first })
        var direct: [Self] = []
        for raw in paired.keys.sorted() {
            let id = key(raw)
            guard !id.isEmpty, seen.insert(id).inserted, let address = paired[raw] else { continue }
            direct.append(Self(id: id, name: address, route: .paired(serverID: raw, fallback: relays[id])))
        }
        for host in shared {
            let id = host.id.uuidString.lowercased()
            if seen.insert(id).inserted { result.append(Self(id: id, name: host.name, route: .relay(host))) }
        }
        return result + direct
    }
}

/// Device management uses the full directory, independent of the Work filter.
/// A Cloud UUID identifies a registration, not a server or a physical device.
struct PadManagedDevice: Identifiable {
    let host: PadWorkspaceDevice?
    let registration: CloudDevice?
    let icon: DeviceIcon
    let name: String
    let isLocal: Bool
    private(set) var subtitle: String
    private(set) var relayStatus: PadDeviceStatus?

    var isCurrent: Bool { host?.route == .current }
    var badgeID: String { host?.id ?? registration?.id.uuidString.lowercased() ?? "local" }
    var id: String { isLocal ? "local" : (host == nil ? "cloud:" : "host:") + badgeID }

    @MainActor func selectorOption(connection: PadConnection, workspace: PadWorkspace,
                                   loading: Bool, issue: String?) -> GlobalDeviceOption? {
        guard let host else { return nil }
        let status: PadDeviceStatus?
        if let relayStatus {
            status = relayStatus
        } else if loading {
            status = (PadL10n("正在连接主机…"), nil)
        } else if issue != nil {
            status = nil
        } else {
            switch host.route {
            case .current:
                status = connection.deviceStatus(in: workspace)
            case .cloud: status = ("Cloud", .online)
            case .paired(let id, let fallback):
                if fallback == nil && PadPairedHosts.shared.isUnreachable(id: id, address: host.name) {
                    status = (PadL10n("暂时无法连接"), nil)
                } else {
                    status = (PadL10n(fallback == nil ? "已配对" : "已配对 · 可转接"), nil)
                }
            case .relay(let grant):
                status = (PadL10n(grant.canOperate ? "转接 · 工作区" : "转接 · 仅项目目录"), nil)
            }
        }
        return GlobalDeviceOption(id: host.id, name: name, icon: icon, detail: status?.text,
            routeDetail: relayStatus == nil ? nil : subtitle,
            routes: host.routeIcons(using: connection, hasCloud: registration != nil),
            state: status?.state, issue: issue)
    }

    static func directory(hosts: [PadWorkspaceDevice], registrations: [CloudDevice],
                          localID: UUID?, connectedMacID: UUID?, pairedMacIDs: [String: UUID],
                          relayStatus: (PadWorkspaceDevice) -> PadDeviceStatus? = { _ in nil },
                          iconForHost: (PadWorkspaceDevice) -> DeviceIcon) -> [Self] {
        var active: [UUID: CloudDevice] = [:]
        for device in registrations where device.revokedAt == nil { active[device.id] = device }
        let local = localID.flatMap { active.removeValue(forKey: $0) }
        let localRow = Self(host: nil, registration: local, icon: .local,
                            name: displayName(local?.displayName, icon: .local), isLocal: true, subtitle: "本机")
        var rows: [Self] = []
        var gateway = "主机"
        for host in hosts {
            let current = host.route == .current
            let macID: UUID?
            switch host.route {
            case .current: macID = connectedMacID ?? pairedMacIDs[host.id]
            case .cloud(let id): macID = id
            case .paired: macID = pairedMacIDs[host.id]
            case .relay: macID = nil
            }
            let mac = macID.flatMap { id -> CloudDevice? in
                guard active[id]?.isDesktopHost == true else { return nil }
                return active.removeValue(forKey: id)
            }
            let hostIcon = iconForHost(host)
            let icon = DeviceIcon.preferred(hostIcon, over: mac?.displayIcon) ?? hostIcon
            let grant = host.relayGrant
            let status = grant == nil ? nil : relayStatus(host)
            let route: String
            switch host.route {
            case .current:
                route = connectedMacID == nil ? "局域网" : "Cloud"
            case .cloud: route = "Cloud"
            case .paired where status == nil:
                route = mac != nil ? "局域网 · Cloud" : (grant == nil ? "局域网" : "局域网 · 转接")
            case .relay, .paired:
                route = String(format: PadL10n("经 %@ 转接"), gateway)
            }
            let name = displayName(mac?.displayName ?? grant?.name ?? host.name, icon: icon)
            rows.append(Self(host: host, registration: mac, icon: icon, name: name,
                             isLocal: false, subtitle: route, relayStatus: status))
            if current { gateway = name }
        }
        rows.insert(localRow, at: rows.first?.isCurrent == true ? 1 : 0)
        for item in registrations {
            guard let device = active.removeValue(forKey: item.id) else { continue }
            let icon = device.displayIcon
            rows.append(Self(host: nil, registration: device, icon: icon,
                             name: displayName(device.displayName, icon: icon), isLocal: false, subtitle: "Cloud"))
        }
        var counts: [String: Int] = [:]
        for row in rows { counts[row.name, default: 0] += 1 }
        for index in rows.indices where !rows[index].isLocal && !rows[index].isCurrent {
            if counts[rows[index].name, default: 0] > 1 {
                let suffix = rows[index].registration?.id.uuidString ?? rows[index].badgeID
                rows[index].subtitle += " · " + String(suffix.prefix(8))
            }
        }
        return rows
    }

    static func displayName(_ name: String?, icon: DeviceIcon) -> String {
        if let name, !name.isEmpty, !name.contains("://") { return name }
        switch icon {
        case .computer: return "电脑"
        case .mobile: return "移动设备"
        case .mac: return "Mac"
        case .macMini: return "Mac mini"
        case .macStudio: return "Mac Studio"
        case .macPro: return "Mac Pro"
        case .imac: return "iMac"
        case .macbook: return "MacBook"
        case .macBookAir: return "MacBook Air"
        case .macBookPro: return "MacBook Pro"
        case .macBookNeo: return "MacBook Neo"
        case .iphone: return "iPhone"
        case .ipad: return "iPad"
        case .centos: return "CentOS"
        case .rhel: return "Red Hat Enterprise Linux"
        case .rocky: return "Rocky Linux"
        case .almalinux: return "AlmaLinux"
        case .opensuse: return "openSUSE"
        case .linuxmint: return "Linux Mint"
        case .arch: return "Arch Linux"
        case .windows, .linux, .ubuntu, .debian, .fedora: return icon.rawValue.capitalized
        }
    }
}

/// Owned by the root mobile connection, outside the tab and session lifetimes.
/// Only a complete directory for the selecting gateway can retire an absent ID.
@MainActor @Observable
final class PadWorkspaceDeviceScope {
    private static let key = "corptie.mobile.deviceScope.v1"
    private static let ownerKey = key + ".gateway"
    private let defaults: UserDefaults
    private(set) var selection: DeviceScopeSelection

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        selection = DeviceScopeSelection.load(from: defaults, key: Self.key)
    }

    func select(_ ids: Set<String>?, available: Set<String>, gateway: String) {
        var next = selection
        next.select(ids, available: available)
        guard next != selection else { return }
        selection = next
        next.save(to: defaults, key: Self.key)
        if next.ids == nil { defaults.removeObject(forKey: Self.ownerKey) }
        else { defaults.set(gateway, forKey: Self.ownerKey) }
    }

    func reconcile(available: Set<String>, gateway: String) {
        guard let ids = selection.ids, !ids.isSubset(of: available),
              defaults.string(forKey: Self.ownerKey) == gateway else { return }
        guard !ids.isDisjoint(with: available) else { return }
        select(ids.intersection(available), available: available, gateway: gateway)
    }

    func remove(_ id: String, available: Set<String>, gateway: String) {
        guard let ids = selection.ids, ids.contains(id), !available.contains(id) else { return }
        let remaining = ids.subtracting([id])
        select(remaining, available: available.union(remaining), gateway: gateway)
    }
}

/// Constant-time geometry for the drag-only message scrollbar. Track taps
/// have no mapping to a content offset; only a relative thumb drag does.
struct PadTimelineScrollbarGeometry {
    let minimumOffset: CGFloat
    let maximumOffset: CGFloat
    let trackHeight: CGFloat
    let thumbHeight: CGFloat
    let thumbY: CGFloat

    init(contentHeight: CGFloat, viewportHeight: CGFloat, topInset: CGFloat,
         bottomInset: CGFloat, trackHeight: CGFloat, offset: CGFloat) {
        minimumOffset = -topInset
        maximumOffset = max(minimumOffset, contentHeight - viewportHeight + bottomInset)
        self.trackHeight = max(0, trackHeight)
        let total = max(1, contentHeight + topInset + bottomInset)
        thumbHeight = min(self.trackHeight, max(36, self.trackHeight * viewportHeight / total))
        let range = maximumOffset - minimumOffset
        let fraction = range > 0 ? min(1, max(0, (offset - minimumOffset) / range)) : 0
        thumbY = fraction * (self.trackHeight - thumbHeight)
    }

    var isScrollable: Bool { maximumOffset > minimumOffset && trackHeight > thumbHeight }

    func offset(start: CGFloat, translation: CGFloat) -> CGFloat {
        guard isScrollable else { return minimumOffset }
        return min(maximumOffset, max(minimumOffset,
            start + translation * (maximumOffset - minimumOffset) / (trackHeight - thumbHeight)))
    }
}

struct PadTimelineBottomGeometry {
    let contentHeight: CGFloat
    let viewportHeight: CGFloat
    let topInset: CGFloat
    let bottomInset: CGFloat
    let offset: CGFloat

    var maximumOffset: CGFloat {
        max(-topInset, contentHeight - viewportHeight + bottomInset)
    }
    var isNearBottom: Bool { maximumOffset - offset <= 2 }

    func tailIsDocked(rowBottom: CGFloat?) -> Bool {
        guard let rowBottom, rowBottom.isFinite, viewportHeight > 1 else { return false }
        // Last row → stack spacing → 1pt marker → vertical padding.
        let expected = viewportHeight - bottomInset - PadTimelineLayoutMetrics.tailClearance
        return abs(rowBottom - expected) <= 3
    }
}

/// Structural viewport changes only; never publish a pixel-by-pixel offset.
struct PadTimelineViewportInsets: Equatable {
    let height: CGFloat
    let top: CGFloat
    let bottom: CGFloat
}

/// Only a stable message identity and viewport-relative position, never text.
struct PadTimelineReadingPosition: Codable, Equatable {
    let followsLatest: Bool
    let entryID: String?
    let minY: Double
    let updatedAt: Date
    var sourceMessageID: String? = nil

    init(followsLatest: Bool, entryID: String?, minY: Double, updatedAt: Date = Date()) {
        self.followsLatest = followsLatest
        self.entryID = entryID
        self.minY = minY.isFinite ? minY : 0
        self.updatedAt = updatedAt
    }

    func resolvingRowID(_ resolve: (String) -> String?) -> Self {
        guard let entryID,
              let target = Self.resolve(entryID, using: resolve)
                ?? sourceMessageID.flatMap({ resolve("message:" + $0) }),
              target != entryID else { return self }
        var result = Self(followsLatest: followsLatest, entryID: target, minY: minY, updatedAt: updatedAt)
        result.sourceMessageID = sourceMessageID
        return result
    }

    static func resolve(_ rowID: String, using resolve: (String) -> String?) -> String? {
        if let target = resolve(rowID) { return target }
        // Commentary-only cards acquire the existing tool card's ID when a
        // tool arrives. Decode their source identity even if SwiftUI coalesced
        // more than one projection update before rendering.
        let prefix = "process:commentary:"
        guard rowID.hasPrefix(prefix) else { return nil }
        return resolve("message:" + rowID.dropFirst(prefix.count))
    }
}

enum PadTimelineJumpPolicy {
    /// An estimated bottom offset alone cannot confirm that content was drawn.
    static func placementConfirmed(tailVisible: Bool, nearBottom: Bool) -> Bool {
        tailVisible && nearBottom
    }

    static func placementConfirmed(lastEntryID: String?, visibleEntryIDs: Set<String>, nearBottom: Bool) -> Bool {
        guard let lastEntryID else { return false }
        return nearBottom && visibleEntryIDs.contains(lastEntryID)
    }
    /// Native scroll geometry is the primary completion signal on iOS 18+.
    /// The realized tail + physical offset remain the legacy fallback.
    static func correctionCompleted(nativeNearBottom: Bool?, tailMinY: CGFloat?,
                                    viewportHeight: CGFloat, distanceToBottom: CGFloat) -> Bool {
        if let nativeNearBottom { return nativeNearBottom }
        return isAtLatest(tailMinY: tailMinY, viewportHeight: viewportHeight, distanceToBottom: distanceToBottom)
    }
    /// A lazy content-size estimate alone is not proof that the latest row is visible.
    static func isAtLatest(tailMinY: CGFloat?, viewportHeight: CGFloat, distanceToBottom: CGFloat) -> Bool {
        guard let tailMinY, tailMinY.isFinite, viewportHeight.isFinite,
              viewportHeight > 1, distanceToBottom.isFinite else { return false }
        return tailMinY >= -1 && tailMinY <= viewportHeight + 1 && distanceToBottom <= 24
    }
}

/// Only a real drag may transfer follow ownership. Tracking/tapping, keyboard
/// resizing, programmatic scrolling and an idle geometry update cannot do so.
struct PadTimelineFollowGesture {
    private(set) var isInteracting = false
    private var startedFollowing = false
    private var startTranslation: CGFloat = 0
    private var startViewportHeight: CGFloat = 0
    private var keyboardWasVisible = false
    private var maximumTranslation: CGFloat = 0
    mutating func beginInteraction(followsLatest: Bool = false, translationY: CGFloat = 0,
                                  viewportHeight: CGFloat = 0, keyboardVisible: Bool = false) {
        isInteracting = true
        startedFollowing = followsLatest
        startTranslation = translationY
        startViewportHeight = viewportHeight
        keyboardWasVisible = keyboardVisible
        maximumTranslation = translationY
    }
    mutating func record(translationY: CGFloat) {
        guard isInteracting, translationY.isFinite else { return }
        maximumTranslation = max(maximumTranslation, translationY)
    }
    var hasHistoryDrag: Bool {
        isInteracting && !keyboardWasVisible && maximumTranslation - startTranslation > 12
    }
    mutating func finish(isNearBottom: Bool, translationY: CGFloat = 0,
                         viewportHeight: CGFloat = 0, keyboardChanged: Bool = false) -> Bool? {
        guard isInteracting else { return nil }
        record(translationY: translationY)
        isInteracting = false
        // A downward finger drag deliberately reveals history. Resizing the
        // viewport while dismissing the keyboard is not that intent.
        // Outside an actual keyboard transition, physical end position wins.
        // In particular an ended recognizer returning zero must not re-enable
        // following after the user has moved into history.
        guard keyboardWasVisible, keyboardChanged else { return isNearBottom }
        let revealedViewport = max(0, viewportHeight - startViewportHeight)
        let movedTowardHistory = maximumTranslation - startTranslation - revealedViewport > 12
        return isNearBottom || (startedFollowing && !movedTowardHistory)
    }
    mutating func reset() { isInteracting = false }
}

struct PadKeyboardViewport: Equatable {
    var isVisible = false
    var isChanging = false
    var revision: UInt64 = 0
}

/// Only structural layout and tail mutations admit a new positioning cycle.
/// Estimated content height and content offset deliberately are not keys.
struct PadTimelinePlacementKey: Equatable {
    let width: CGFloat
    let height: CGFloat
    let topInset: CGFloat
    let bottomInset: CGFloat
    let tailRevision: UInt64
    let tailHeight: CGFloat
    let keyboardRevision: UInt64
}

struct PadTimelinePlacementGate {
    private var key: PadTimelinePlacementKey?
    private var attempts = 0
    var isExhausted: Bool { attempts >= 2 }
    mutating func admit(_ next: PadTimelinePlacementKey) -> Bool {
        if next != key { key = next; attempts = 0 }
        guard attempts < 2 else { return false }
        attempts += 1
        return true
    }
    mutating func reset() { key = nil; attempts = 0 }
}

enum PadTimelineJumpPresentation {
    static func showsButton(hasMessages: Bool, atBottom: Bool) -> Bool {
        hasMessages && !atBottom
    }
    static func showsButton(followsLatest: Bool, docked: Bool, layoutChanging: Bool,
                            interacting: Bool, initiallyPlaced: Bool, placementExhausted: Bool) -> Bool {
        if !followsLatest { return !docked }
        return initiallyPlaced && !docked && !layoutChanging && !interacting && placementExhausted
    }
}

/// The single owner of reading intent. Geometry and button visibility are
/// facts, not commands; an old idle callback cannot revoke an explicit jump.
struct PadTimelineScrollController: Equatable {
    enum Mode: Equatable { case followingLatest, readingHistory, restoring, jumpingLatest }
    private(set) var mode: Mode = .followingLatest
    private(set) var hasNewMessagesBelow = false
    var followsLatest: Bool { mode == .followingLatest || mode == .jumpingLatest }
    var isJumping: Bool { mode == .jumpingLatest }

    mutating func reset(followsLatest: Bool = true) {
        mode = followsLatest ? .followingLatest : .readingHistory
        hasNewMessagesBelow = false
    }
    mutating func beginRestore() { mode = .restoring }
    mutating func finishRestore() { if mode == .restoring { mode = .readingHistory } }
    mutating func beginUserScroll() { mode = .readingHistory }
    mutating func setFollowsLatest(_ value: Bool) {
        guard !isJumping, mode != .restoring else { return }
        mode = value ? .followingLatest : .readingHistory
        if value { hasNewMessagesBelow = false }
    }
    mutating func prepareForHistoryPrepend(preservingLatestFollow: Bool) {
        if !preservingLatestFollow { setFollowsLatest(false) }
    }
    @discardableResult mutating func timelineTailDidChange() -> Bool {
        if followsLatest { return true }
        hasNewMessagesBelow = true
        return false
    }
    mutating func jumpToLatest() { mode = .jumpingLatest; hasNewMessagesBelow = false }
    mutating func confirmLatest() {
        guard followsLatest else { return }
        mode = .followingLatest
    }
}

/// Event-only, bounded diagnostics. Neither observation nor message text is
/// retained here; transient lazy layout gaps are candidates, not proof of loss.
final class PadTimelineVisibilityAudit {
    enum State: String { case emptyData, visible, missingRows, outOfBounds }
    private var last: State?
    private var transitions = 0
    private var placementEvents = 0
    private var windowStartedAt: TimeInterval?
    private func renewBudget(now: TimeInterval) {
        if windowStartedAt == nil || now - (windowStartedAt ?? now) >= 60 {
            windowStartedAt = now
            transitions = 0
            placementEvents = 0
        }
    }
    func shouldLogPlacementEvent(now: TimeInterval = Date.timeIntervalSinceReferenceDate) -> Bool {
        renewBudget(now: now)
        guard placementEvents < 100 else { return false }
        placementEvents += 1
        return true
    }
    func transition(entryCount: Int, visibleCount: Int, offset: CGFloat,
                    minimum: CGFloat, maximum: CGFloat,
                    now: TimeInterval = Date.timeIntervalSinceReferenceDate) -> State? {
        renewBudget(now: now)
        let next: State = entryCount == 0 ? .emptyData
            : !offset.isFinite || offset < minimum - 2 || offset > maximum + 2 ? .outOfBounds
            : visibleCount == 0 ? .missingRows : .visible
        guard next != last else { return nil }
        last = next
        guard transitions < 20 else { return nil }
        transitions += 1
        return next
    }
}

enum PadTimelineLayoutMetrics {
    static let rowSpacing: CGFloat = 12
    static let processInset: CGFloat = 8
    static func processWidth(lane: CGFloat) -> CGFloat {
        min(MessageBubbleWidthPolicy.maximumProcessWidth, max(0, lane - 2 * processInset))
    }
    static func noteWidth(lane: CGFloat) -> CGFloat {
        max(1, processWidth(lane: lane) - ProcessTimelineGuide.indent)
    }
    static let bottomMessageGap: CGFloat = 8
    static let verticalPadding: CGFloat = 12
    static let tailClearance: CGFloat = rowSpacing + 1 + verticalPadding
    static let horizontalMargin: CGFloat = 16
    static func laneWidth(viewportWidth: CGFloat) -> CGFloat {
        scrollContentWidth(viewportWidth: viewportWidth - horizontalMargin * 2)
    }
    /// The scroll viewport already excludes the outer margins.
    static func scrollContentWidth(viewportWidth: CGFloat) -> CGFloat {
        guard viewportWidth.isFinite else { return 0 }
        return max(0, viewportWidth).rounded(.down)
    }
}

enum PadComposerHeightPolicy {
    static func height(text: String, measured: CGFloat, isPhone: Bool) -> CGFloat {
        let height = text.isEmpty ? ComposerShellMetrics.minimumInputHeight
            : ComposerShellMetrics.resolvedInputHeight(for: measured)
        return isPhone ? max(36, height) : height
    }
}

enum PadProjectReturnSwipePolicy {
    static func opensPreviousTask(horizontal: CGFloat, vertical: CGFloat) -> Bool {
        horizontal <= -64 && abs(horizontal) > abs(vertical) * 1.5
    }
}

enum PadConversationSwipePolicy {
    enum Destination { case taskList, detail }
    enum Edge { case left, right }
    static func isHorizontal(x: CGFloat, y: CGFloat) -> Bool {
        x.isFinite && y.isFinite && abs(x) > abs(y) * 1.5
    }
    static func destination(horizontal: CGFloat, vertical: CGFloat, contentOwnsGesture: Bool = false,
                            edge: Edge? = nil) -> Destination? {
        guard !contentOwnsGesture, abs(horizontal) > (edge == nil ? 64 : 32),
              isHorizontal(x: horizontal, y: vertical) else { return nil }
        if edge == .left, horizontal <= 0 { return nil }
        if edge == .right, horizontal >= 0 { return nil }
        return horizontal > 0 ? .taskList : .detail
    }
}

enum PadServerConnectionStatus: Equatable {
    case connecting, connected, streamInterrupted, disconnected

    static func resolve(
        hasPairing: Bool,
        realtimeConnected: Bool,
        hasInterrupted: Bool = false,
        reconnectFailed: Bool = false
    ) -> Self {
        guard hasPairing else { return .disconnected }
        if realtimeConnected { return .connected }
        return hasInterrupted || reconnectFailed ? .streamInterrupted : .connecting
    }

    var title: String {
        switch self {
        case .connecting: "正在连接服务器"
        case .connected: "已连接服务器"
        case .streamInterrupted: "实时消息暂时中断，正在重连"
        case .disconnected: "现在已经断开连接"
        }
    }
}

enum PadWorkspaceLayoutPolicy {
    static let outlineWidth: CGFloat = 294
    static let preferredOutlineWidth: CGFloat = 368
    static let detailsWidth: CGFloat = 250
    static let minimumConversationWidth: CGFloat = 440

    struct Columns: Equatable {
        let maximumListWidth: CGFloat
        let showsDetails: Bool

        func listWidth(for preferred: CGFloat) -> CGFloat {
            min(max(preferred, outlineWidth), maximumListWidth)
        }
    }

    // The tabs sit inside the list. Use the full safe width for the columns.
    static func columns(isRegularWidth: Bool, width: CGFloat) -> Columns? {
        let available = width - minimumConversationWidth - 1
        guard isRegularWidth, available >= outlineWidth else { return nil }
        let hasDetails = available >= outlineWidth + detailsWidth + 1
        return Columns(maximumListWidth: available - (hasDetails ? detailsWidth + 1 : 0),
                       showsDetails: hasDetails)
    }
}

/// The visible width may be constrained by a narrow window. Keep the user's
/// preferred width until a drag actually changes it, even across rotations.
@MainActor @Observable
final class PadWorkspaceColumnWidth {
    private static let key = "corptie.ipad.workbench.listWidth"
    private let defaults: UserDefaults
    private var preferred: CGFloat
    private var preview: CGFloat?

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let stored = defaults.double(forKey: Self.key)
        preferred = stored > 0 ? stored : PadWorkspaceLayoutPolicy.preferredOutlineWidth
    }

    func width(in layout: PadWorkspaceLayoutPolicy.Columns) -> CGFloat {
        layout.listWidth(for: preview ?? preferred)
    }

    func resize(by translation: CGFloat, in layout: PadWorkspaceLayoutPolicy.Columns, commit: Bool) {
        let start = layout.listWidth(for: preferred)
        let width = layout.listWidth(for: start + translation.rounded())
        if commit {
            if width != start {
                preferred = width
                defaults.set(Double(width), forKey: Self.key)
            }
            preview = nil
        } else if preview != width {
            preview = width
        }
    }

    func cancel() { preview = nil }
}

enum PadStatusBarBackdropLayout {
    static let fadeHeight: CGFloat = 16

    static func height(topInset: CGFloat) -> CGFloat {
        topInset > 0 ? topInset + fadeHeight : 0
    }

    static func solidStop(topInset: CGFloat) -> CGFloat {
        let total = height(topInset: topInset)
        return total > 0 ? max(0, min(1, topInset / total)) : 0
    }
}

enum PadSettingsNavigationPolicy {
    static let outlineWidth: CGFloat = 238

    static func usesStack(isCompactWidth: Bool) -> Bool {
        isCompactWidth
    }
}

/// Pure geometry: menu stays above the module and inside the conversation's
/// visible top edge, including after the keyboard or split view changes size.
struct PadMentionMenuPlacement {
    let width: CGFloat
    let height: CGFloat
    let offsetY: CGFloat
    init(moduleTop: CGFloat, moduleWidth: CGFloat, preferredHeight: CGFloat) {
        let gap: CGFloat = 8
        width = max(0, min(360, moduleWidth))
        height = max(0, min(preferredHeight, moduleTop - gap * 2))
        offsetY = -height - gap
    }
}

extension ClientWorkerSession {
    /// The host checks the owning merge again before accepting a deletion.
    func canRequestConflictDeletion(for session: ClientSession) -> Bool {
        guard sessionPurpose == .temporaryProcessing, session.sessionPurpose == .temporaryProcessing,
              let processingSource, session.processingSource == processingSource,
              processingSource == "worktree_management" || processingSource == "child_reclamation",
              session.sessionKind == "worker", session.workerSessionId == id, session.projectId == projectId,
              logicalSessionId == id, session.logicalSessionId == id, currentSessionId == session.id,
              !archived, !session.archived, deletionStatus != "deleting" else { return false }
        func finished(_ status: String) -> Bool {
            switch SessionExecutionState(executionStatus: status) {
            case .complete, .failed, .cancelled: true
            case .running, .blocked, nil: false
            }
        }
        return finished(session.executionStatus) && finished(executionStatus)
    }
}

typealias PadOutlineSort = ProjectOutlineSort

extension ProjectOutlineSort {
    func projects(_ items: [ClientProject], latestSessionActivity: [String: String] = [:],
                  formalMessagesOnly: Bool = false) -> [ClientProject] {
        ordered(items, id: { $0.id }, title: { $0.name },
                sortAt: { latestSessionActivity[$0.id] ?? (formalMessagesOnly ? "" : $0.updatedAt) })
    }

    static func filteredProjectSessions(_ items: [ClientSession], showingArchived: Bool, focusedProjectID: String?,
                                        query: String, projectName: (String) -> String?) -> [ClientSession] {
        items.filter { session in
            guard session.archived == showingArchived, showingArchived || !session.isPersonalChat else { return false }
            if let focusedProjectID, session.projectId != focusedProjectID { return false }
            return query.isEmpty || session.title.localizedCaseInsensitiveContains(query)
                || session.projectId.flatMap(projectName)?.localizedCaseInsensitiveContains(query) == true
        }
    }

    func phoneHostSessions(_ items: [ClientSession], archived: Bool, query: String) -> [ClientSession] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matches = items.filter {
            $0.archived == archived && (term.isEmpty || $0.title.localizedCaseInsensitiveContains(term))
        }
        return ordered(matches, id: { $0.id }, title: { $0.title },
                       sortAt: { $0.sortAt ?? "" }, pinned: { $0.pinned })
    }

    func tasks(_ items: [ClientWorkerSession], latestSessionActivity: [String: String] = [:],
               showingArchived: Bool = false) -> [ClientWorkerSession] {
        let visible = items.filter { $0.archived == showingArchived && ($0.sessionPurpose ?? .ordinary) == .ordinary }
        return ordered(visible, id: { $0.id }, title: { $0.title },
                       sortAt: { latestSessionActivity[$0.id] ?? $0.sortAt ?? $0.createdAt ?? "" })
    }
}

struct PadProjectSessionGroup {
    let items: [ClientSession]
    let count: Int
    var firstSessionID: String? { items.first?.id }

    init(_ items: [ClientSession], collapsedCount: Int) {
        self.items = items
        count = items.count + collapsedCount
    }
}

/// One bit per visible sibling column. Build only while traversing the
/// filtered session tree, so a hidden sibling cannot leave a dangling line.
struct PadSessionBranch: Equatable {
    static let maximumIndent = 4
    let depth: Int
    let continuations: UInt8
    let parentTitle: String

    func continues(at level: Int) -> Bool {
        continuations & (1 << level) != 0
    }

    static func child(of parent: Self?, title: String, hasNext: Bool) -> Self {
        let depth = (parent?.depth ?? 0) + 1
        let level = min(depth, maximumIndent) - 1
        let ancestors = (parent?.continuations ?? 0) & ((UInt8(1) << level) - 1)
        return Self(depth: depth, continuations: hasNext ? ancestors | (1 << level) : ancestors,
                    parentTitle: title)
    }
}

struct PadDeviceRows {
    // Publish the keys used to merge devices with their rows in one update.
    // Only timeline messages ahead of inventory need a separate session key.
    private(set) var projectActivity: [String: String] = [:]
    private var newerSessionActivity: [String: String] = [:]
    func sessionSortTime(_ row: ClientSession) -> String {
        newerSessionActivity[row.id] ?? row.sortAt ?? ""
    }

    var projectsByID: [String: ClientProject] = [:]
    var hierarchyProjection = PadTaskOutlineHierarchy()
    var projectSessions: [ClientSession] = []
    private(set) var ungroupedSessions: [ClientSession] = []
    private(set) var parentByID: [String: String] = [:]
    private(set) var childCounts: [String: Int] = [:]
    private(set) var branches: [String: PadSessionBranch] = [:]
    private var hiddenDescendants: [String: [String]] = [:]

    func showsUnread(_ id: String, unread: Set<String>) -> Bool {
        if unread.contains(id) { return true }
        guard !unread.isEmpty, let descendants = hiddenDescendants[id] else { return false }
        return !unread.isDisjoint(with: descendants)
    }

    var sessionsByProject: [String: PadProjectSessionGroup] = [:]
    var taskMetadata: [String: ClientWorkerSession] = [:]
    private(set) var visibleChats: [ClientSession] = []
    // Rows and indices are a single snapshot. Disclosing a BOT never regroups the conversation inventory.
    private(set) var chatGroups: [BotChatGroup<Int>] = []
    var orderedProjects: [ClientProject] = []

    func isActivityReorder(of old: Self) -> Bool {
        guard projectActivity != old.projectActivity || newerSessionActivity != old.newerSessionActivity ||
                !projectSessions.elementsEqual(old.projectSessions, by: { $0.id == $1.id }),
              orderedProjects.elementsEqual(old.orderedProjects, by: { $0.id == $1.id }),
              chatGroups.elementsEqual(old.chatGroups, by: { $0.id == $1.id && $0.rows.count == $1.rows.count }),
              projectSessions.count == old.projectSessions.count else { return false }
        guard visibleChats.elementsEqual(old.visibleChats, by: { $0.id == $1.id }) else { return false }
        let projects = Dictionary(old.projectSessions.lazy.map { ($0.id, $0.projectId ?? "") },
                                  uniquingKeysWith: { first, _ in first })
        return projectSessions.allSatisfy { projects[$0.id] == ($0.projectId ?? "") }
    }

    init() {}

    @MainActor init(workspace: PadWorkspace, sort: PadOutlineSort, searchText: String, showingArchived: Bool,
                    archivedSessions: [ClientSession], focusedProject: ClientProject?,
                    expandedParentIDs: Set<String>, roleIDs: [String] = []) {
        self.init()
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasSearch = !query.isEmpty
        orderedProjects = workspace.projects
        if let focusedProject { orderedProjects = orderedProjects.filter { $0.id == focusedProject.id } }
        let projectsByID = Dictionary(workspace.projects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        self.projectsByID = projectsByID
        if sort == .updated { projectActivity = workspace.latestSessionActivityByProject }
        let orderedTasks = sort.tasks(workspace.tasks, latestSessionActivity: workspace.latestSessionActivityByTask,
                                 showingArchived: showingArchived).filter {
            query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)
                    || (projectsByID[$0.projectId]?.displayName ?? "").localizedCaseInsensitiveContains(query)
        }
        hierarchyProjection = PadTaskOutlineHierarchy(filtered: orderedTasks, inventory: workspace.tasks,
            expanded: expandedParentIDs, searching: !query.isEmpty)
        taskMetadata = Dictionary(workspace.tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
        let matching = PadOutlineSort.filteredProjectSessions(
            showingArchived ? archivedSessions : workspace.sessions, showingArchived: showingArchived,
            focusedProjectID: focusedProject?.id, query: query, projectName: { projectsByID[$0]?.displayName })
        let sorted = sort.ordered(matching, id: { $0.id }, title: { $0.title }, sortAt: { session in
            let time = workspace.sessionSortTime(session)
            if time > (session.sortAt ?? "") { newerSessionActivity[session.id] = time }
            return time
        }, pinned: { $0.pinned })
        let tree = SessionListHierarchy(sorted, project: \.projectId, owner: {
            $0.sessionPurpose == .coordinationShadow ? nil : $0.logicalSessionId ?? $0.id
        }, parent: \.outlineParentID)
        parentByID = tree.parentByID
        childCounts = tree.childrenByID.mapValues(\.count)
        let children = Dictionary(grouping: sorted) { tree.parentByID[$0.id] }
        var ordered: [ClientSession] = []
        var hiddenCount: [String: Int] = [:]
        var descendants: [String: [String]] = [:]
        var lines: [String: PadSessionBranch] = [:]
        func append(_ session: ClientSession, branch: PadSessionBranch? = nil, hiddenBy: String? = nil) {
            if let hiddenBy {
                descendants[hiddenBy, default: []].append(session.id)
                hiddenCount[session.projectId ?? "", default: 0] += 1
            } else {
                ordered.append(session)
                if let branch { lines[session.id] = branch }
            }
            guard let siblings = children[session.id] else { return }
            // Rows without a management record have no disclosure button.
            // Always expose their children until metadata arrives.
            let task = session.workerSessionId.flatMap { taskMetadata[$0] }
            let canCollapse = task != nil && task?.projectId == session.projectId
                && (task?.sessionPurpose ?? .ordinary) == .ordinary
                && (session.sessionPurpose ?? .ordinary) == .ordinary
            let expanded = hasSearch || !canCollapse || session.workerSessionId.map(expandedParentIDs.contains) == true
            let owner = hiddenBy ?? (expanded ? nil : session.id)
            for (offset, child) in siblings.enumerated() {
                let path: PadSessionBranch? = owner == nil
                    ? .child(of: branch, title: session.title, hasNext: offset + 1 < siblings.count) : nil
                append(child, branch: path, hiddenBy: owner)
            }
        }
        for root in children[nil] ?? [] { append(root) }
        branches = lines
        hiddenDescendants = descendants
        projectSessions = ordered
        sessionsByProject = Dictionary(grouping: ordered, by: { $0.projectId ?? "" }).mapValues { rows in
            PadProjectSessionGroup(rows, collapsedCount: hiddenCount[rows.first?.projectId ?? "", default: 0])
        }
        if sessionsByProject.keys.contains(where: { projectsByID[$0] == nil }) {
            ungroupedSessions = ordered.filter { projectsByID[$0.projectId ?? ""] == nil }
        }
        if !query.isEmpty || showingArchived {
            orderedProjects = orderedProjects.filter {
                sessionsByProject[$0.id] != nil || (!showingArchived && $0.displayName.localizedCaseInsensitiveContains(query))
            }
        }
        let chats = showingArchived ? [] : workspace.independentSessions.filter {
            query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)
        }
        visibleChats = sort == .name ? workspace.orderedSessions(chats, sort: sort) : chats
        if !showingArchived, focusedProject == nil {
            let visible = visibleChats
            chatGroups = BotChatGroup<Int>.ordered(Array(visible.indices), availableRoleIDs: hasSearch ? [] : roleIDs,
                key: { .init(roleID: visible[$0].roleId) }, row: { $0 })
        }
    }
}

/// The key is for presentation only. Requests always use the source's transport and raw ID.
struct PadProjectOrder: Equatable {
    static func key(_ host: String, _ resource: String) -> String {
        let device = PadWorkspaceDevice.key(host)
        return "\(device.utf8.count):\(device):\(resource)"
    }

    private(set) var ids: [String]
    init(_ saved: [String] = []) {
        var seen = Set<String>()
        ids = saved.filter { seen.insert($0).inserted }
    }

    mutating func include(_ inventory: [String]) {
        var known = Set(ids)
        for id in inventory where known.insert(id).inserted { ids.append(id) }
    }

    /// Swap only visible slots. Filtered, offline and later pages keep their ranks.
    mutating func move(_ sources: [String], before target: String?, visible: [String]) {
        let moving = Set(sources)
        guard !moving.isEmpty, moving.count == sources.count, moving.isSubset(of: visible),
              target.map({ !moving.contains($0) && visible.contains($0) }) ?? true else { return }
        var result = visible.filter { !moving.contains($0) }
        let offset = target.flatMap { result.firstIndex(of: $0) } ?? result.endIndex
        result.insert(contentsOf: visible.filter(moving.contains), at: offset)
        guard result != visible else { return }
        include(visible)
        let shown = Set(visible)
        var i = 0
        for index in ids.indices where shown.contains(ids[index]) {
            ids[index] = result[i]
            i += 1
        }
    }

    func ordered<T: Identifiable>(_ items: [T], by sort: PadOutlineSort,
                                  project: (T) -> ClientProject, activity: (T) -> String?) -> [T] where T.ID == String {
        if sort != .standard {
            return sort.ordered(items, id: { $0.id }, title: { project($0).name },
                sortAt: { activity($0) ?? "" })
        }
        guard !ids.isEmpty else { return items }
        var remaining = Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0) })
        let known = ids.compactMap { remaining.removeValue(forKey: $0) }
        return known + items.filter { remaining[$0.id] != nil }
    }
}

typealias PadProjectExpansionStore = ProjectOutlineExpansionStore

/// Only deliberate disclosures are persisted. The inventory scope identifies both host and principal.
@MainActor @Observable
final class PadBotExpansion {
    private let defaults: UserDefaults
    private var storageKey: String?
    private var expanded: Set<String> = []

    init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    func bind(to scope: String?) {
        let key = scope.map { "corptie.mobile.expandedBots." + $0 }
        guard key != storageKey else { return }
        storageKey = key
        expanded = Set(key.flatMap { defaults.stringArray(forKey: $0) } ?? [])
    }

    func isExpanded(_ key: BotChatKey, searching: Bool = false) -> Bool {
        searching || expanded.contains(key.outlineID)
    }

    func canCollapse(_ groups: [BotChatGroup<Int>]) -> Bool {
        !expanded.isEmpty && groups.contains { !$0.rows.isEmpty && isExpanded($0.id) }
    }

    func toggle(_ key: BotChatKey) {
        let id = key.outlineID
        if expanded.remove(id) == nil { expanded.insert(id) }
        if let storageKey { defaults.set(Array(expanded), forKey: storageKey) }
    }

    func collapseAll() {
        guard !expanded.isEmpty else { return }
        expanded.removeAll()
        if let storageKey { defaults.removeObject(forKey: storageKey) }
    }
}

extension ProjectOutlineExpansionStore {
    func loadMobile(serverID: String, defaults: UserDefaults = .standard) -> Set<String> {
        let marker = "corptie.mobile.projectExpansionScoped"
        let saved = load()
        guard !defaults.bool(forKey: marker) else { return saved }
        let scoped = Set(saved.map { PadProjectOrder.key(serverID, $0) })
        save(scoped)
        defaults.set(true, forKey: marker)
        return scoped
    }
}

enum PadProcessClockPolicy {
    static func canAdvance(
        isActiveProcess: Bool,
        clientIsOnline: Bool,
        sessionExecutionStatus: String?,
        sceneIsActive: Bool
    ) -> Bool {
        isActiveProcess
            && clientIsOnline
            && sessionExecutionStatus == "running"
            && sceneIsActive
    }
}

func padUserInputStatusText(_ status: String?, submittedLocally: Bool) -> String {
    switch status {
    case "dispatching": return "正在提交，等待确认"
    case "unknown": return "提交结果待同步，请勿重复提交"
    case "submitted": return "已提交，等待会话更新"
    case "cancelled": return "已取消请求"
    case "pending" where submittedLocally: return "已提交，等待会话更新"
    default: return "此问题已失效"
    }
}

struct PendingCommand: Codable {
    let requestID: String
    let sessionID: String
    let kind: String
    let serverID: String
    let address: String
    let draftSessionID: String?
    // The host resolves a logical command to its Session row before claiming
    // the receipt. Capture that exact row now, never infer it on a retry.
    let receiptSessionID: String?

    init(requestID: String, sessionID: String, kind: String, serverID: String, address: String,
         draftSessionID: String? = nil, receiptSessionID: String? = nil) {
        self.requestID = requestID
        self.sessionID = sessionID
        self.kind = kind
        self.serverID = serverID
        self.address = address
        self.draftSessionID = draftSessionID
        self.receiptSessionID = receiptSessionID
    }
}

struct ReceiptReconciliationKey: Hashable {
    let requestID: String
    let serverID: String
    let address: String
    let deviceID: String?
}

struct PadCommandBinding: Equatable {
    let logicalID: String
    let sessionID: String
    let routingVersion: Int?
    let bindingID: String?
}

struct CommandConfirmation: Identifiable {
    let id = UUID()
    let command: ClientConversationCommand
    let text: String
    let binding: PadCommandBinding
    let draftSessionID: String
    let draftRevision: Int
    let serverID: String
    let address: String
    let deviceID: String?
}

/// Deduplicates automatic history requests emitted by scroll geometry. A new
/// pagination cursor rearms a reader that remains near the top; underfilled
/// timelines may bootstrap a bounded number of pages, matching the Mac client.
struct PadHistoryAutoLoadGate: Equatable {
    private(set) var scope: String?
    private(set) var lastNearTopCursor: String?
    private(set) var underfilledRequestCount = 0
    private(set) var lastUnderfilledCursor: String?

    mutating func requestCursor(
        scope: String,
        before: String?,
        nearTop: Bool,
        userInitiated: Bool,
        underfilled: Bool,
        isLoading: Bool,
        connectionBusy: Bool
    ) -> String? {
        if self.scope != scope {
            self.scope = scope
            lastNearTopCursor = nil
            underfilledRequestCount = 0
            lastUnderfilledCursor = nil
        }
        if !nearTop { lastNearTopCursor = nil }
        guard let before, !isLoading, !connectionBusy else { return nil }

        if underfilled {
            guard underfilledRequestCount < 4,
                  lastUnderfilledCursor != before else { return nil }
            lastUnderfilledCursor = before
            underfilledRequestCount += 1
            return before
        }

        // Match the macOS native timeline: programmatic layout, initial
        // placement and anchor restoration are never allowed to masquerade as
        // a reader gesture and start pulling older pages.
        guard userInitiated, nearTop, lastNearTopCursor != before else { return nil }
        lastNearTopCursor = before
        return before
    }
}

/// Precomputed once when inventory/filter/expansion changes; row rendering only
/// performs dictionary lookups, including the footer after each visible subtree.
struct PadTaskOutlineHierarchy {
    var tasks: [ClientWorkerSession] = []
    var taskByID: [String: ClientWorkerSession] = [:]
    var childCountByParent: [String: Int] = [:]
    var depthByWorkerSessionID: [String: Int] = [:]
    var rootByWorkerSessionID: [String: String] = [:]
    var footerParentByRowID: [String: String] = [:]

    init() {}

    init(filtered: [ClientWorkerSession], inventory: [ClientWorkerSession], expanded: Set<String>, searching: Bool) {
        let inventoryByID = Dictionary(inventory.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var candidates = filtered
        var seen = Set(filtered.map(\.id))
        var offset = 0
        while offset < candidates.count {
            if let id = candidates[offset].parentLogicalSessionId, let parent = inventoryByID[id],
               parent.projectId == candidates[offset].projectId, (parent.sessionPurpose ?? .ordinary) == .ordinary,
               seen.insert(parent.id).inserted { candidates.append(parent) }
            offset += 1
        }
        taskByID = Dictionary(candidates.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        // Retain an unresolved edge while its parent page is offline. Promoting
        // the child to a root would also expose it in an unrelated project.
        let nodes = candidates.map { TaskHierarchyIndex.Node(id: $0.id, projectId: $0.projectId, parentWorkerSessionId: $0.parentLogicalSessionId) }
        let index = TaskHierarchyIndex(nodes: nodes)
        let visibleExpansion = searching ? Set(candidates.map(\.id)) : expanded
        tasks = TaskHierarchyIndex.visibleOrder(nodes: nodes, expanded: visibleExpansion).compactMap { taskByID[$0] }
        childCountByParent = index.childrenByParentID.mapValues(\.count)
        depthByWorkerSessionID = index.depthByWorkerSessionID
        rootByWorkerSessionID = index.rootByWorkerSessionID
        for root in candidates where visibleExpansion.contains(root.id) {
            footerParentByRowID[index.childrenByParentID[root.id]?.last ?? root.id] = root.id
        }
    }
}

struct PadProcessRows {
    let steps: [ConversationExecutionStep]
    let phases: [ExecutionPhase]
}

/// Live paragraphs and tool groups keep their own collection items and scroll
/// anchors. Only adjoining parts of the same execution share vertical space.
struct PadProgressRow: Equatable, Sendable {
    enum Part: Sendable { case clock, note, tools }
    let part: Part
    let next: Part?
    let hasLaterNote: Bool

    var spacingAfter: CGFloat? { next == nil ? nil : 0 }
    var guide: ProcessTimelineGuide.Segment? {
        switch part {
        case .clock: hasLaterNote ? .header : nil
        case .note: hasLaterNote ? .throughNote : .lastNote
        case .tools: hasLaterNote ? .through : nil
        }
    }

    func bottomInset(expanded: Bool) -> CGFloat {
        guard let next else { return 0 }
        if part == .clock { return 4 }
        if part == .tools && expanded { return 12 }
        return part == .note && next == .note ? 12 : 0
    }

    static func layout(_ entries: [ConversationEntry<ClientMessage>]) -> [String: Self] {
        var rows: [String: Self] = [:]
        var next: Part?
        var hasLaterNote = false
        for entry in entries.reversed() {
            let part: Part
            switch entry.kind {
            case .process where entry.processLayout == .elapsed: part = .clock
            case .process where entry.processLayout == .tools: part = .tools
            case .message(let message) where ConversationReplyProgressProjection.isProgressNote(message):
                part = .note
            default:
                next = nil
                hasLaterNote = false
                continue
            }
            rows[entry.id] = Self(part: part, next: next, hasLaterNote: hasLaterNote)
            next = part == .clock ? nil : part
            hasLaterNote = part != .clock && (part == .note || hasLaterNote)
        }
        return rows
    }
}

/// The history window counts a group once. Its visible children use the same
/// native scrolling, reuse and measurement paths as independent messages.
struct PadAutomationRows {
    struct Child {
        let parentID: String
        let row: ConversationAutomationRow
        let spacingAfter: CGFloat?
        let guide: ProcessTimelineGuide.Segment?
    }
    var byID: [String: Child] = [:]
    var ids: [String: [String]] = [:]

    mutating func set(_ group: ConversationAutomationGroup<ClientMessage>, parent: String, expanded: Set<String>) {
        for id in ids[parent] ?? [] { byID[id] = nil }
        let rows = group.rows(expanded: expanded)
        ids[parent] = rows.map(\.id)
        // The list adds its ordinary message gap only after the last visible
        // row. Keep a small gap between adjacent, separately painted receipts.
        var connects = false
        for (index, row) in rows.enumerated() {
            let next = index + 1 < rows.count ? rows[index + 1].content : nil
            let guide: ProcessTimelineGuide.Segment?
            var gap: CGFloat? = next == nil ? nil : 0
            switch row.content {
            case .group:
                connects = row.expanded && row.alerts.isEmpty
                guide = connects ? .header : nil
            case .section:
                if case .section = next, connects {
                    guide = .throughNote
                } else {
                    guide = connects ? .lastNote : .note
                    connects = false
                }
            case .record, .more:
                if case .record = next { gap = 6 }
                guide = nil
                connects = false
            }
            byID[row.id] = Child(parentID: parent, row: row, spacingAfter: gap, guide: guide)
        }
    }
}

@MainActor @Observable
final class PadWorkspace {
    let cleanup = TaskSessionCleanup()
    var cleanupScope: TaskSessionCleanupScope?
    var deletionIssues: [PadEntityCommandState.Target: String] = [:]

    func applyDeletion(_ outcome: PadEntityCommandState.Outcome, notice: String, connection: PadConnection) {
        let target = outcome.pending.target
        switch outcome.status {
        case "target_present", "rejected":
            deletionIssues[target] = notice
        case "completed", "target_absent":
            deletionIssues[target] = nil
            if let id = selection, let selected = sessionsByID[id] {
                switch target {
                case .task(let worker) where selected.workerSessionId == worker: selection = nil
                case .project(let project) where selected.projectId == project: selection = nil
                default: break
                }
            }
        default: return
        }
        if outcome.status == "target_absent" || outcome.status == "target_present" ||
           (outcome.status == "completed" && !realtimeConnected) {
            inventoryDirty = true
            scheduleRefresh(connection)
        }
    }

    func cleanupClient(_ connection: PadConnection) async throws -> TaskSessionCleanupClient {
        guard connection.canWriteWorkspace, connection.showsCurrentDevice
        else { throw ClientConnectionError.invalidCredential }
        return TaskSessionCleanupClient(transport: try await connection.transport(), paired: true)
    }

    func protectedCleanupTasks(_ items: [TaskSessionCleanupItem], connection: PadConnection) throws -> Set<String> {
        guard connection.canWriteWorkspace, connection.showsCurrentDevice
        else { throw ClientConnectionError.invalidCredential }
        var protected = Set<String>()
        let deletions = connection.deviceCommands().deletions
        for item in items {
            guard let id = item.sessionId, !deletions.isPending(.task(item.id)) else {
                protected.insert(item.id)
                continue
            }
            let voice = voiceDrafts[connection.automationNotificationScope + "|" + id]
            if drafts[id]?.isEmpty == false || draftImages[id]?.isEmpty == false || draftMentions[id]?.isEmpty == false
                || voice?.busy == true || voice?.isEmpty == false || pending?.sessionID == id
                || pending?.draftSessionID == id || pending?.receiptSessionID == id
                || submissions.values.contains(where: { $0.sessionID == id }) {
                protected.insert(item.id)
            }
        }
        return protected
    }

    func beginCleanup(projectId: String, items: [TaskSessionCleanupItem], connection: PadConnection, completedOnly: Bool = false,
                      review: TaskSessionCleanup.Review? = nil) {
        let scope = connection.automationNotificationScope
        let operationScope = connection.operationScope
        guard !connection.deviceCommands().deletions.isPending(.project(projectId)) else { return }
        cleanup.begin(projectId: projectId, selected: items, completedOnly: completedOnly, open: { [weak self] in
            guard let self, scope == connection.automationNotificationScope else { throw CancellationError() }
            return try await self.cleanupClient(connection)
        }, protected: { [weak self] items in
            guard let self, scope == connection.automationNotificationScope else { throw CancellationError() }
            return try self.protectedCleanupTasks(items, connection: connection)
        }, review: review, canSubmit: {
            guard scope == connection.automationNotificationScope, connection.canWriteWorkspace,
                  connection.showsCurrentDevice else { return false }
            let deletions = connection.deviceCommands().deletions
            return !deletions.isPending(.project(projectId)) && (review == nil || !deletions.isBusy)
        }, submitting: { [weak self] sending in
            guard let self, scope == connection.automationNotificationScope, let id = self.selection,
                  sending.contains(where: { $0.sessionId == id && $0.id == self.sessionsByID[id]?.workerSessionId }) else { return }
            self.selection = nil
        }, completed: { [weak self] notice in
            guard let self else { return }
            self.cleanup.dismiss(notice.id)
            guard scope == connection.automationNotificationScope else { return }
            let needsAttention = notice.retained + notice.attention > 0 || notice.keptOccupiedWorktree
            if notice.completedOnly || (review != nil && needsAttention) {
                let outcome: OperationNotificationOutcome = !needsAttention ? .succeeded
                    : (notice.deleted > 0 ? .partial : .attention)
                let title = outcome == .succeeded
                    ? String(format: PadL10n("已清理 %lld 个任务会话"), Int64(notice.deleted))
                    : PadL10n("清理任务会话")
                connection.operationNotifications.complete(.init(id: notice.id, category: .worktree,
                    outcome: outcome, name: title,
                    summary: notice.completionMessage), expectedScope: operationScope)
            }
            var issues = self.deletionIssues
            for item in notice.items {
                issues[.task(item.id)] = item.state == .retained ? taskSessionCleanupReason(item.reason) : nil
            }
            if issues != self.deletionIssues { self.deletionIssues = issues }
            if notice.deleted + notice.attention > 0 { await self.inventory(connection) }
        })
    }

    var creations: [PadConversationCreation] = []
    var projects: [ClientProject] = []
    var tasks: [ClientWorkerSession] = [] {
        didSet {
            shortcutTaskByID = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            var children: [String: [ClientWorkerSession]] = [:]
            for task in tasks {
                if let parent = parentTask(of: task) { children[parent.id, default: []].append(task) }
            }
            shortcutChildren = children
        }
    }
    func parentTask(of task: ClientWorkerSession) -> ClientWorkerSession? {
        guard let id = task.parentLogicalSessionId, let parent = shortcutTaskByID[id],
              parent.projectId == task.projectId, parent.id != task.id else { return nil }
        return parent
    }
    private(set) var shortcutTaskByID: [String: ClientWorkerSession] = [:]
    private(set) var shortcutChildren: [String: [ClientWorkerSession]] = [:]
    private var childState = TaskChildrenState()
    var taskChildrenCursors: [String: String] { childState.cursors }
    var taskChildrenLoading: Set<String> { childState.loading }
    var taskChildrenErrors: [String: String] { childState.errors }
    var loadedTaskChildrenVersions: [String: Int] { childState.versions }
    @ObservationIgnored private var taskChildrenScope = ""

    func prepareTaskChildrenScope(_ connection: PadConnection) {
        let scope = "\(connection.automationNotificationScope)|\(connection.address)"
        guard taskChildrenScope != scope else { return }
        taskChildrenScope = scope
        childState = TaskChildrenState()
    }

    func loadTaskChildren(_ parent: ClientWorkerSession, connection: PadConnection, more: Bool = false, force: Bool = false) async {
        prepareTaskChildrenScope(connection)
        let scope = taskChildrenScope
        let inventory = shortcutTaskByID
        guard let request = childState.begin(id: parent.id, project: parent.projectId, logicalID: parent.logicalSessionId,
            version: parent.hierarchy?.revision ?? parent.resourceVersion ?? 0, more: more, force: force,
            contains: { inventory[$0] != nil }) else { return }
        defer { childState.finish(request) }
        func currentParent() -> ClientWorkerSession? {
            guard !Task.isCancelled, childState.isCurrent(request),
                  scope == "\(connection.automationNotificationScope)|\(connection.address)",
                  let current = shortcutTaskByID[parent.id], current.projectId == parent.projectId,
                  current.logicalSessionId == parent.logicalSessionId else { return nil }
            return current
        }
        do {
            let api = ClientWorkerSessionHierarchyAPI(transport: try await connection.transport(), surface: .pairedDevice)
            let page = try await api.page(projectID: parent.projectId,
                parentLogicalSessionID: try ClientSessionOwnershipContract.requireLogicalID(parent.logicalSessionId),
                cursor: request.cursor, includeArchived: true)
            guard let current = currentParent(), childState.accept(request, page: page,
                currentVersion: current.hierarchy?.revision ?? current.resourceVersion ?? 0) else { return }
            var changes: [String: ClientWorkerSession] = [:]
            var additions: [ClientWorkerSession] = []
            for item in page.ancestors + page.tasks {
                if let old = shortcutTaskByID[item.id] {
                    guard (item.resourceVersion ?? 0) >= (old.resourceVersion ?? 0), old != item else { continue }
                    changes[item.id] = item
                } else { additions.append(item) }
            }
            guard !changes.isEmpty || !additions.isEmpty else { return }
            tasks = tasks.map { changes[$0.id] ?? $0 } + additions
            rebuildGroups()
        } catch {
            guard currentParent() != nil, !(error is CancellationError) else { return }
            childState.fail(request, error: error, fallback: PadConnection.explain(error))
        }
    }
    var sessions: [ClientSession] = []
    var tasksByProject: [String: [ClientWorkerSession]] = [:]
    var discussionsByProject: [String: [ClientSession]] = [:]
    /// Sessions outside any Project (macOS "Chat" group), in inventory order.
    private(set) var independentSessions: [ClientSession] = []
    var sessionsByID: [String: ClientSession] = [:]
    var logicalSessionAliases: [String: String] = [:]
    func detailSession(_ reference: String) -> ClientSession? {
        sessionsByID[reference] ?? logicalSessionAliases[reference].flatMap { sessionsByID[$0] }
    }
    // Only retain confirmed changes that the paged Session inventory hasn't caught up to.
    private var modeReceipts: [String: (scope: ClientDetailBusinessScope, mode: ClientSessionSuperMode)] = [:]

    func superMode(for session: ClientSession, scope: ClientDetailBusinessScope) -> ClientSessionSuperMode? {
        guard let current = ClientSessionSuperMode(session: session) else { return nil }
        if let receipt = modeReceipts[session.id], receipt.scope == scope, receipt.mode.supersedes(current) { return receipt.mode }
        return current
    }

    func acceptSuperMode(_ outcome: PadEntityCommandState.Outcome, connection: PadConnection) {
        guard outcome.pending.kind == ClientWorkerSessionCommand.update.kind, outcome.status == "completed",
              let result = outcome.result, let receipt = ClientSessionSuperMode(result: result),
              outcome.pending.target == .task(receipt.ownerID),
              let session = sessionsByID[receipt.sessionID] else { return }
        let scope = connection.businessDisplayScope(sessionID: session.id, workerSessionID: session.workerSessionId, projectID: session.projectId)
        guard let current = superMode(for: session, scope: scope), receipt.supersedes(current) else { return }
        modeReceipts[receipt.sessionID] = (scope, receipt)
    }
    /// Client-recorded formal-message timestamps by Session id. Only user
    /// messages and final model replies may advance Project/Task ordering.
    private(set) var recordedFormalMessageActivityBySession: [String: String] = [:]
    private(set) var latestSessionActivityByProject: [String: String] = [:]
    private(set) var latestSessionActivityByTask: [String: String] = [:]
    private(set) var processingProjectIDs: Set<String> = []
    private(set) var executionByWorkerSessionID: [String: String] = [:]
    private(set) var activityByWorkerSessionID: [String: TaskSessionActivity] = [:]
    private(set) var sessionIDByWorkerSessionID: [String: String] = [:]
    /// Unread projection (macOS `ProjectRailUnreadSummary`): Sessions whose agent output
    /// the user has not opened, the Projects they belong to, and independent chats.
    private(set) var unreadSessionIDs: Set<String> = []
    private(set) var unreadProjectIDs: Set<String> = []
    private(set) var hasUnreadIndependentSessions = false
    /// Sequences already submitted as read receipts; hides the dot until the host echoes the cursor.
    @ObservationIgnored private var submittedReadSequences: [String: Int] = [:]
    @ObservationIgnored private var readReceiptScope = ""
    @ObservationIgnored private(set) var needsInventoryReset = false
    var inventoryComplete = false
    @ObservationIgnored private var restoredScope: String?
    @ObservationIgnored private var sessionOffsets: [String: Int] = [:]
    @ObservationIgnored private var unreadCountByProject: [String: Int] = [:]
    @ObservationIgnored private var processingCountByProject: [String: Int] = [:]
    private(set) var outlineRevision = 0
    var syncTurn: ConversationExecutionTurn?
    var syncExecutionStatus: String?
    var syncActivity: String?
    private(set) var syncStatus: SessionSyncStatus = .synchronizing
    var syncActiveTurnID: String?
    var syncStoppingTurnID: String?
    var syncPageRevision: String?
    private(set) var messageQueue = ClientMessageQueueState(sessionID: "")
    @ObservationIgnored var syncHandle: SessionHandle?

    var selection: String? {
        didSet { if oldValue != selection { selectSession(from: oldValue, to: selection) } }
    }
    @ObservationIgnored private var applyingTextChange = false
    var messages: [ClientMessage] = [] {
        didSet { if !applyingTextChange && oldValue != messages { reconcileAuthoritativeOutgoing(); refreshDisplayEntries() } }
    }
    var outgoingMessages: [String: [ClientMessage]] = [:] {
        didSet {
            if oldValue[selection ?? ""] != outgoingMessages[selection ?? ""] { refreshDisplayEntries() }
        }
    }
    private(set) var latestConversationChecklist: ConversationExecutionPlan?
    private(set) var activeDelegations: [ClientCoordinationProgress] = []
    var pinnedChecklist: ConversationExecutionPlan? {
        latestConversationChecklist?.closed == true ? nil : latestConversationChecklist
    }
    func canEditChecklist(_ plan: ConversationExecutionPlan, in sessionID: String) -> Bool {
        guard selection == sessionID, plan.closed != true, let owner = plan.logicalSessionId, !owner.isEmpty,
              let session = detailSession(sessionID), session.sessionPurpose != .coordinationShadow else { return false }
        return session.logicalSessionId == owner
    }

    func openChecklistAssignment(_ assignment: ConversationExecutionPlan.Assignment) {
        guard let id = assignment.destinationSessionID else { return }
        let session = detailSession(id)
        if let owner = assignment.logicalSessionId, let current = session?.logicalSessionId, current != owner { return }
        selection = session?.id ?? id
    }
    private var timelineErrors: [ConversationErrorRecord] = []
    var conversationErrors: [ConversationErrorRecord] {
        [statusError, noticeError].compactMap { $0 } + timelineErrors
    }
    private(set) var displayEntries: [ConversationEntry<ClientMessage>] = []
    private(set) var displayEntryByID: [String: ConversationEntry<ClientMessage>] = [:]
    private(set) var tailDisplayRevision: UInt64 = 0
    private(set) var processPresentations: [String: ConversationProcessPresentation] = [:]
    private(set) var activeProcessEntryID: String?
    private(set) var processRows: [String: PadProcessRows] = [:]
    private(set) var progressRows: [String: PadProgressRow] = [:]
    private(set) var processReplyBounds: [String: ConversationReplyProgressProjection.ReplyBounds] = [:]
    private(set) var replyQuestions: [String: String] = [:]
    private(set) var timelineRowAliases: [String: String] = [:]
    private(set) var automationRows = PadAutomationRows()
    private(set) var automationDisclosures: Set<String> = []
    @ObservationIgnored private var disclosuresBySession: [String: Set<String>] = [:]
    @ObservationIgnored private var projectedSessionID: String?
    @ObservationIgnored private var projectedChecklistOwnerID: String?
    @ObservationIgnored private var projectedChecklistWorkerSessionID: String?
    @ObservationIgnored private var projectedMessages: [ClientMessage] = []
    @ObservationIgnored private var projectedMessageLimit = 0
    @ObservationIgnored private var totalDisplayEntryCount = 0
    @ObservationIgnored private var visibleMessageLimits: [String: Int] = [:]
    // While reading, a burst at the tail must not evict the rows under the
    // finger. This flag never retains messages from a different projection.
    @ObservationIgnored var holdsReadingWindow = false
    @ObservationIgnored private var inspectorStores: [String: PadInspectorStore] = [:]
    @ObservationIgnored private var lastDuplicateProjectionDiagnostic = ""
    private static let timelineLog = Logger(subsystem: "com.corptie.mobile", category: "TimelineProjection")
    private static let initialDisplayWeight = 20
    private static let historyDisplayWeightIncrement = 100
    private(set) var visibleMessageLimit = 20
    var outgoingStates: [String: String] = [:] {
        didSet {
            // Delivery failures can arrive without any accompanying message edit.
            guard outgoingStates != oldValue,
                  oldValue.values.contains(where: { $0.hasPrefix("发送失败") })
                    || outgoingStates.values.contains(where: { $0.hasPrefix("发送失败") }) else { return }
            updateConversationErrors(from: visibleMessages)
        }
    }
    var outgoingRequestIDs: [String: String] = [:]
    @ObservationIgnored var validatedDeliveryIdentityScope: String?
    @ObservationIgnored var restoredAcknowledgementScope: String?
    var lastTimelineRevision: Int?
    // A transient contiguous history window; never persisted as the live tail.
    private(set) var navigationMessages: [ClientMessage]? = nil
    private var navigationBefore: String?
    @ObservationIgnored private var navigationEpoch = UUID()
    var isNavigatingHistory: Bool { navigationMessages != nil }
    var visibleMessages: [ClientMessage] {
        navigationMessages ?? latestMessages
    }

    private var latestMessages: [ClientMessage] {
        let outgoing = outgoingMessages[selection ?? ""] ?? []
        let timeline = outgoing.isEmpty ? messages : interleaveOutgoing(outgoing)
        guard let deleted = deletedMessageIDs[selection ?? ""], !deleted.isEmpty else { return timeline }
        return timeline.filter { !deleted.contains($0.id) || !canDeleteUnreceivedMessage($0) }
    }

    private func interleaveOutgoing(_ outgoing: [ClientMessage]) -> [ClientMessage] {
        let received = Set(messages.map(\.id))
        let local = outgoing.filter { !received.contains($0.id) }
        guard !local.isEmpty else { return messages }
        func sentAt(_ item: ClientMessage) -> Date? {
            guard let value = item.createdAt else { return nil }
            return (try? Date.ISO8601FormatStyle().parse(value))
                ?? (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value))
        }
        // Preserve server order and keep each instruction with its process and reply.
        // Only the local outbox needs ordering when receipts arrive out of sequence.
        let pending = local.map { (item: $0, date: sentAt($0) ?? .distantFuture) }
            .sorted { $0.date < $1.date }
        var index = 0
        var result: [ClientMessage] = []
        result.reserveCapacity(messages.count + pending.count)
        for message in messages {
            if index < pending.count, message.type == "userMessage", let date = sentAt(message) {
                while index < pending.count, pending[index].date < date {
                    result.append(pending[index].item)
                    index += 1
                }
            }
            result.append(message)
        }
        result.append(contentsOf: pending[index...].map(\.item))
        return result
    }

    private var deletedMessageIDs: [String: Set<String>] = [:] {
        didSet { refreshDisplayEntries() }
    }
    @ObservationIgnored private var deletedMessageScope: String?

    private func readingPositionKey(serverID: String, deviceID: String?) -> String {
        // Length-prefixed components avoid delimiter collisions.
        let device = deviceID ?? ""
        return "timelineReadingPositions:v1:\(serverID.utf8.count):\(serverID):\(device)"
    }

    func readingPosition(serverID: String, deviceID: String?, sessionID: String) -> PadTimelineReadingPosition? {
        let saved = defaults.data(forKey: readingPositionKey(serverID: serverID, deviceID: deviceID))
            .flatMap { try? JSONDecoder().decode([String: PadTimelineReadingPosition].self, from: $0) }?[sessionID]
        return sessionID == selection ? saved?.resolvingRowID(resolveTimelineRowID) : saved
    }

    func resolveTimelineRowID(_ rowID: String) -> String? {
        if automationRows.byID[rowID] != nil { return rowID }
        return PadTimelineReadingPosition.resolve(rowID) { timelineRowAliases[$0] }
    }

    /// A reading anchor follows a tool into the finished reply. Its expansion
    /// belongs to the live run and must never open the entire transcript.
    func resolveProcessDisclosureRowID(_ rowID: String) -> String? {
        guard let target = resolveTimelineRowID(rowID) else { return nil }
        if target == rowID { return target }
        guard let entry = displayEntryByID[target], entry.isProcessGroup else { return nil }
        if rowID.hasPrefix("process:run:"), entry.processLayout != .tools { return nil }
        return target
    }

    func toggleAutomation(_ id: String) {
        if let child = automationRows.byID[id], let group = displayEntryByID[child.parentID]?.automationGroup {
            group.toggle(child.row.key, in: &automationDisclosures)
            updateAutomationRows(group, parent: child.parentID)
        } else if let entry = displayEntryByID[id], case .message(let message) = entry.kind,
                  message.isAutomationReceipt {
            let key = ConversationAutomationRow.detailKey(message.id)
            if automationDisclosures.remove(key) == nil { automationDisclosures.insert(key) }
        }
    }

    private func updateAutomationRows(_ group: ConversationAutomationGroup<ClientMessage>, parent: String) {
        let previous = automationRows.ids[parent] ?? []
        automationRows.set(group, parent: parent, expanded: automationDisclosures)
        var aliases = timelineRowAliases
        for id in previous where automationRows.byID[id] == nil { aliases[id] = parent }
        for id in automationRows.ids[parent] ?? [] where id != parent {
            aliases[id] = nil
        }
        if aliases != timelineRowAliases { timelineRowAliases = aliases }
    }

    private func revealAutomation(_ messageID: String, in rowID: String) -> String {
        guard let group = displayEntryByID[rowID]?.automationGroup,
              let target = group.reveal(messageID, in: &automationDisclosures) else { return rowID }
        updateAutomationRows(group, parent: rowID)
        return target
    }

    func saveReadingPosition(_ position: PadTimelineReadingPosition,
                             serverID: String, deviceID: String?, sessionID: String) {
        guard !serverID.isEmpty, !sessionID.isEmpty,
              position.followsLatest || position.entryID != nil else { return }
        let key = readingPositionKey(serverID: serverID, deviceID: deviceID)
        var records = defaults.data(forKey: key)
            .flatMap { try? JSONDecoder().decode([String: PadTimelineReadingPosition].self, from: $0) } ?? [:]
        var record = position
        if sessionID == selection, let id = record.entryID,
           let entry = displayEntryByID[automationRows.byID[id]?.parentID ?? id] {
            switch entry.kind {
            case .message(let item): record.sourceMessageID = item.id
            case .process(_, let items): record.sourceMessageID = items.first?.id
            }
        }
        records[sessionID] = record
        if records.count > 100 {
            records = Dictionary(uniqueKeysWithValues: records.sorted {
                $0.value.updatedAt > $1.value.updatedAt
            }.prefix(100).map { ($0.key, $0.value) })
        }
        if let data = try? JSONEncoder().encode(records) { defaults.set(data, forKey: key) }
    }

    func prepareDeletedMessageScope(_ connection: PadConnection) {
        let scope = connection.serverID + "|" + (connection.deviceID ?? "")
        guard scope != deletedMessageScope else { return }
        deletedMessageScope = scope
        deletedMessageIDs = defaults.data(forKey: "deletedUnreceivedMessages:" + scope)
            .flatMap { try? JSONDecoder().decode([String: Set<String>].self, from: $0) } ?? [:]
    }

    func cancelQueuedMessage(_ connection: PadConnection, sessionID: String, messageID: String) async {
        guard connection.canWriteWorkspace else { return }
        guard selection == sessionID, capabilities?.cancelQueuedMessage == true,
              let message = messages.first(where: { $0.id == messageID }),
              let operationID = message.receiptWaitOperationId ?? message.cancellableQueuedMessageOperationID else { return }
        let key = connection.serverID + "|" + sessionID + "|" + operationID
        guard cancellingQueuedMessages.insert(key).inserted else { return }
        defer { cancellingQueuedMessages.remove(key) }
        let server = connection.serverID
        let routedID = detailSession(sessionID)?.logicalSessionId ?? capabilities?.sessionId ?? sessionID
        let revision = lastTimelineRevision
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            try await api.cancelQueuedMessage(sessionId: routedID, operationId: operationID, endReceiptWait: message.receiptWaitOperationId != nil)
            guard selection == sessionID, connection.serverID == server else { return }
            status = message.receiptWaitOperationId != nil ? "已结束等待。" : "已取消排队。"
            await waitForRealtimeTimelineOrFallback(connection, after: revision)
        } catch {
            guard selection == sessionID, connection.serverID == server else { return }
            if let failure = error as? ClientServiceFailure, failure.code == "MESSAGE_NOT_QUEUED" {
                status = "消息已不在队列中，可能已经开始处理，未执行取消。"
                await waitForRealtimeTimelineOrFallback(connection, after: revision)
            } else {
                reportStatusError("取消结果未确认，请刷新消息状态后重试。")
            }
        }
    }

    func canDeleteUnreceivedMessage(_ message: ClientMessage) -> Bool {
        guard message.presentationKind == .userMessage else { return false }
        if message.userMessageStatus != nil { return message.deletionAvailable == true }
        let status = UserMessageStatusPresentation(authoritativeStatus: message.userMessageStatus,
            legacyStatus: message.status, localDeliveryState: outgoingStates[message.id])
        switch status?.kind {
        case .deliveryFailed, .processingFailed, .cancelled, .retryStopped: return true
        default: return false
        }
    }

    func deleteUnreceivedMessage(_ connection: PadConnection, sessionID: String, messageID: String) async {
        guard connection.canWriteWorkspace else { return }
        guard connection.deviceID != nil, !connection.serverID.isEmpty else { return }
        if let message = messages.first(where: { $0.id == messageID }), sessionID == selection {
            guard canDeleteUnreceivedMessage(message), capabilities?.deleteUnreceivedMessage == true else {
                status = "请更新 Mac 后端以启用所有设备同步删除。"
                return
            }
            let key = connection.serverID + "|delete|" + sessionID + "|" + messageID
            guard cancellingQueuedMessages.insert(key).inserted else { return }
            defer { cancellingQueuedMessages.remove(key) }
            let server = connection.serverID, revision = lastTimelineRevision
            do {
                let api = ClientSessionAPI(transport: try await connection.transport())
                try await api.deleteUnreceivedMessage(sessionId: capabilities?.sessionId ?? sessionID, messageId: messageID)
                try await messageOutbox.removeDeletedMessages(serverID: server, deviceID: connection.deviceID ?? "",
                    sessionID: sessionID, messageIDs: [messageID])
                guard selection == sessionID, connection.serverID == server else { return }
                outgoingMessages[sessionID]?.removeAll { $0.id == messageID }
                outgoingStates.removeValue(forKey: messageID)
                status = "已删除，其他设备将同步移除。"
                await waitForRealtimeTimelineOrFallback(connection, after: revision)
            } catch {
                guard selection == sessionID, connection.serverID == server else { return }
                let code = (error as? ClientServiceFailure)?.code ?? ""
                reportStatusError(["MESSAGE_MAY_HAVE_BEEN_RECEIVED", "MESSAGE_DELIVERY_UNPROVEN"].contains(code)
                    ? "无法确认模型未接收这条消息，不能删除。"
                    : "删除结果未确认，请刷新后重试；重复删除不会重复执行。")
            }
            return
        }
        prepareDeletedMessageScope(connection)
        let scope = deletedMessageScope
        let current = sessionID == selection ? messages.first(where: { $0.id == messageID }) : nil
        guard let message = current ?? outgoingMessages[sessionID]?.first(where: { $0.id == messageID }),
              canDeleteUnreceivedMessage(message) else { return }
        defer { scheduleMessageDelivery(connection) }
        do {
            // Invalidate old sender callbacks before crossing the actor boundary.
            deliveryRevision &+= 1
            let records = try await messageOutbox.all()
            if let record = records.first(where: {
                $0.serverID == connection.serverID && $0.deviceID == connection.deviceID
                    && $0.displaySessionID == sessionID
                    && ($0.messageID == messageID || $0.authoritativeMessageID == messageID)
            }) {
                guard record.submissionStartedAt == nil else {
                    status = "这条消息曾尝试发送，需要先核对服务端记录，不能仅在本机删除。"
                    return
                }
                guard try await messageOutbox.discardTerminal(record.id) else { return }
            }
            guard deletedMessageScope == scope,
                  scope == connection.serverID + "|" + (connection.deviceID ?? "") else { return }
            // Recheck against any authoritative update received while deleting.
            let latest = sessionID == selection ? messages.first(where: { $0.id == messageID }) : nil
            guard canDeleteUnreceivedMessage(latest ?? message) else { return }
            var next = deletedMessageIDs
            next[sessionID, default: []].insert(messageID)
            let encoded = try JSONEncoder().encode(next)
            defaults.set(encoded, forKey: "deletedUnreceivedMessages:" + (scope ?? ""))
            deletedMessageIDs = next
            outgoingMessages[sessionID]?.removeAll { $0.id == messageID }
            outgoingStates.removeValue(forKey: messageID)
            status = "已删除尚未发出的本机消息。"
        } catch { reportStatusError("删除失败，消息仍保留，请稍后重试。") }
    }

    func reconcileAuthoritativeOutgoing() {
        guard let selection else { return }
        guard !(outgoingMessages[selection] ?? []).isEmpty else { return }
        let received = Set(messages.map(\.id)).union(messages.compactMap(\.clientMessageId))
        let removed = (outgoingMessages[selection] ?? []).filter {
            received.contains($0.id)
        }
        guard !removed.isEmpty else { return }
        let ids = Set(removed.map(\.id))
        outgoingMessages[selection]?.removeAll { ids.contains($0.id) }
        for id in ids { outgoingStates.removeValue(forKey: id) }
    }

    func acknowledgeOutgoing(localID: String, messageID: String, sessionID: String) {
        // An ACK retires the local failure/unknown row even if the server
        // keeps this message queued or it is cancelled before dispatch.
        for id in [localID, messageID] where outgoingStates[id] != nil {
            outgoingStates.removeValue(forKey: id)
        }
        guard outgoingMessages[sessionID]?.contains(where: { $0.id == localID || $0.id == messageID }) == true else { return }
        outgoingMessages[sessionID]?.removeAll { $0.id == localID || $0.id == messageID }
    }

    private static func sameDisplayedTail(_ lhs: ConversationEntry<ClientMessage>?,
                                          _ rhs: ConversationEntry<ClientMessage>?) -> Bool {
        guard lhs?.processReplyState == rhs?.processReplyState,
              lhs?.processReplyCompleted == rhs?.processReplyCompleted else { return false }
        return switch (lhs?.kind, rhs?.kind) {
        case (nil, nil): true
        case (.message(let left)?, .message(let right)?):
            left == right && lhs?.mediaItems == rhs?.mediaItems && lhs?.coordinationFailures == rhs?.coordinationFailures
                && lhs?.automationGroup?.revision == rhs?.automationGroup?.revision
        case (.process(let leftID, let left)?, .process(let rightID, let right)?):
            leftID == rightID && left == right
        default: false
        }
    }

    @discardableResult
    private func updateConversationErrors(from source: [ClientMessage]) -> ConversationErrorProjection {
        let errors = ConversationErrorProjection(items: isNavigatingHistory ? source + latestMessages : source,
                                                 localDeliveryStates: outgoingStates)
        if timelineErrors != errors.records { timelineErrors = errors.records }
        return errors
    }

    private func refreshDisplayEntries() {
        let source = visibleMessages
        // A jump to older history replaces the visible window, not the active task.
        let checklistSource = isNavigatingHistory ? messages : source
        let session = selection.flatMap { detailSession($0) }
        let owner = session?.logicalSessionId ?? selection
        let latest = checklistSource.lazy.compactMap(\.executionPlan).filter {
            $0.matchesChecklistOwner(logicalSessionID: owner, workerSessionID: session?.workerSessionId)
        }
            .max { $0.revision < $1.revision }
        if latestConversationChecklist != latest { latestConversationChecklist = latest }
        let active = ClientCoordinationProgress.activeBatches(messages.lazy.compactMap(\.coordinationProgress), owner: owner)
        if activeDelegations != active { activeDelegations = active }
        let errors = updateConversationErrors(from: source)
        guard source != projectedMessages || visibleMessageLimit != projectedMessageLimit
                || projectedChecklistOwnerID != owner || projectedChecklistWorkerSessionID != session?.workerSessionId
                || projectedSessionID != selection else { return }
        let previousEntries = projectedSessionID == selection ? displayEntries : []
        projectedSessionID = selection
        projectedChecklistOwnerID = owner
        projectedChecklistWorkerSessionID = session?.workerSessionId
        projectedMessages = source
        projectedMessageLimit = visibleMessageLimit
        let rows = ConversationTimeline.makeEntries(from: source).filter { !errors.isErrorOnly($0) }
        let projection = ConversationReplyProgressProjection.project(ConversationAutomationGroup.grouping(rows))
        let allEntries = projection.entries.filter { entry in
            guard case .message(let message) = entry.kind, let plan = message.executionPlan,
                  plan.matchesChecklistOwner(logicalSessionID: owner, workerSessionID: session?.workerSessionId) else { return true }
            return plan.closed == true
        }
        totalDisplayEntryCount = allEntries.count
        let visibleEntries = Self.visibleEntries(from: allEntries, limit: visibleMessageLimit,
            preserving: holdsReadingWindow && !isNavigatingHistory ? previousEntries.first?.id : nil)
        var entryPositions: [String: Int] = [:]
        entryPositions.reserveCapacity(visibleEntries.count)
        var nextEntries: [ConversationEntry<ClientMessage>] = []
        nextEntries.reserveCapacity(visibleEntries.count)
        var duplicateEntryCount = 0
        for entry in visibleEntries {
            if let index = entryPositions[entry.id] {
                nextEntries[index] = entry
                duplicateEntryCount += 1
            } else {
                entryPositions[entry.id] = nextEntries.count
                nextEntries.append(entry)
            }
        }
        if duplicateEntryCount > 0 {
            let diagnostic = "\(selection ?? "none")|\(lastTimelineRevision ?? -1)"
            if diagnostic != lastDuplicateProjectionDiagnostic {
                lastDuplicateProjectionDiagnostic = diagnostic
                Self.timelineLog.fault("Recovered \(duplicateEntryCount, privacy: .public) duplicate Timeline display identities for \(diagnostic, privacy: .public)")
            }
        }
        let tailChanged = !Self.sameDisplayedTail(displayEntries.last, nextEntries.last)
        let questions = Dictionary(source.filter { $0.type == "userMessage" }.map {
            ($0.id, String(($0.presentationText ?? $0.text).prefix(180)))
        }, uniquingKeysWith: { _, latest in latest })
        if replyQuestions != questions { replyQuestions = questions }
        let previousEntryByID = previousEntries.isEmpty ? [:] : displayEntryByID
        displayEntries = nextEntries
        let progress = PadProgressRow.layout(nextEntries)
        if progressRows != progress { progressRows = progress }
        displayEntryByID = Dictionary(nextEntries.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        // Keep only current source aliases plus one previous visible generation.
        // Never accumulate aliases across Sessions or historical projections.
        var aliases = projection.rowIDsBySourceID
        for entry in previousEntries where aliases[entry.id] == nil {
            if case .process(_, let items) = entry.kind,
               let target = items.lazy.compactMap({ aliases["message:" + $0.id] }).first {
                aliases[entry.id] = target
            }
        }
        let retained = ConversationAutomationGroup.preservingDisclosure(automationDisclosures,
            from: previousEntries, to: nextEntries)
        // Streaming text often changes only the last body. Keep existing
        // disclosure controls and their measured content in that case.
        let disclosuresChanged = retained != automationDisclosures
        if disclosuresChanged { automationDisclosures = retained }
        if disclosuresChanged || automationRows.ids.keys.contains(where: { displayEntryByID[$0]?.automationGroup == nil })
            || nextEntries.contains(where: { entry in
                guard let group = entry.automationGroup else { return false }
                return group.revision != previousEntryByID[entry.id]?.automationGroup?.revision
            }) {
            var controls = PadAutomationRows()
            for entry in nextEntries {
                if let group = entry.automationGroup {
                    controls.set(group, parent: entry.id, expanded: retained)
                }
            }
            if !previousEntries.isEmpty {
                for (id, child) in automationRows.byID where controls.byID[id] == nil {
                    if let parent = aliases[child.parentID] { aliases[id] = parent }
                }
            }
            automationRows = controls
        }
        if timelineRowAliases != aliases { timelineRowAliases = aliases }
        if processReplyBounds != projection.boundsByRowID { processReplyBounds = projection.boundsByRowID }
        if tailChanged { tailDisplayRevision &+= 1 }
        let now = Date()
        rebuildProcessPresentations(now: now, previousEntries: previousEntryByID)
    }

    private func rebuildProcessPresentations(now: Date, previousEntries: [String: ConversationEntry<ClientMessage>]) {
        let previousRows = processRows
        processRows = Dictionary(displayEntries.compactMap { entry in
            guard case let .process(_, items) = entry.kind else { return nil }
            if let previous = previousEntries[entry.id], case let .process(_, priorItems) = previous.kind,
               previous.isReplyTail == entry.isReplyTail, priorItems == items, let rows = previousRows[entry.id] {
                return (entry.id, rows)
            }
            let steps = ConversationExecutionProjection.steps(for: items, isReplyTail: entry.isReplyTail)
            return (entry.id, PadProcessRows(steps: steps, phases: ExecutionPhase.project(steps)))
        }, uniquingKeysWith: { _, latest in latest })
        processPresentations = Dictionary(displayEntries.compactMap { entry in
            guard case let .process(_, items) = entry.kind else { return nil }
            let state = entry.processReplyState ?? ConversationProcessPresentation.state(for: items)
            let currentStepTitle = state == .running ? processRows[entry.id]?.steps.last?.currentActionTitle : nil
            let bounds = processReplyBounds[entry.id]
            let duration = entry.processLayout == .tools ? nil : bounds?.startedAt.flatMap { start in
                (state == .running ? now : bounds?.endedAt).flatMap { end in
                    ConversationProcessPresentation.durationText(startedAt: start, endingAt: end,
                        showSeconds: state == .running)
                }
            } ?? ConversationProcessPresentation.durationText(for: items, now: now)
            return (entry.id, ConversationProcessPresentation(
                state: state, count: ConversationExecutionProjection.displayedCount(for: items),
                duration: duration,
                currentStepTitle: currentStepTitle, subagentCount: ConversationExecutionProjection.subagentCount(for: items)))
        }, uniquingKeysWith: { _, latest in latest })
        activeProcessEntryID = displayEntries.last(where: {
            $0.processLayout != .tools && processPresentations[$0.id]?.state == .running
        })?.id
    }

    private static func visibleEntries(
        from entries: [ConversationEntry<ClientMessage>],
        limit: Int, preserving firstID: String?
    ) -> [ConversationEntry<ClientMessage>] {
        var remainingWeight = limit
        var startIndex = entries.endIndex
        while startIndex > entries.startIndex {
            let candidateIndex = entries.index(before: startIndex)
            remainingWeight -= entries[candidateIndex].displayWeight
            startIndex = candidateIndex
            if remainingWeight <= 0 { break }
        }
        if let firstID, let previous = entries[..<startIndex].lastIndex(where: { $0.id == firstID }) {
            startIndex = previous
        }
        return startIndex == entries.startIndex ? entries : Array(entries[startIndex...])
    }

    var hasHiddenDisplayHistory: Bool {
        totalDisplayEntryCount > displayEntries.count
    }

    /// The presentation window expands locally before an older network page is
    /// requested. This is the same two-stage history policy as macOS.
    var historyRequestCursor: String? {
        if hasHiddenDisplayHistory {
            return "resident:\(visibleMessageLimit):\(messages.first?.id ?? "empty")"
        }
        return isNavigatingHistory ? navigationBefore : before
    }

    @discardableResult
    func revealEarlierDisplayEntries() -> Bool {
        guard hasHiddenDisplayHistory else { return false }
        let current = holdsReadingWindow ? displayEntries.reduce(0) { $0 + $1.displayWeight } : visibleMessageLimit
        visibleMessageLimit = max(visibleMessageLimit, current) + Self.historyDisplayWeightIncrement
        if let selection { visibleMessageLimits[selection] = visibleMessageLimit }
        refreshDisplayEntries()
        return true
    }

    /// A window is not a replacement for all loaded history. During submission,
    /// an empty projection is not proof that the conversation was cleared.
    func applyLatestWindow(
        _ items: [ClientMessage], cursor: String?, revision: Int?,
        authoritativeItemIDs: [String]? = nil, supplementalItemIDs: [String]? = nil
    ) {
        if let revision, let previous = lastTimelineRevision, revision < previous { return }
        if items.isEmpty, !messages.isEmpty, let revision, let previous = lastTimelineRevision, revision == previous { return }
        if items.isEmpty, !messages.isEmpty, !(outgoingMessages[selection ?? ""] ?? []).isEmpty { return }
        let previous = messages
        let reconciliation = ClientTimelineWindowReconciler.reconcile(
            existing: messages, incoming: items, nextBefore: cursor, existingBefore: before,
            authoritativeItemIds: authoritativeItemIDs, supplementalItemIds: supplementalItemIDs
        )
        messages = reconciliation.messages
        before = reconciliation.before
        if let revision { lastTimelineRevision = revision }
        if let selection {
            let received = Set(items.map(\.id))
            outgoingMessages[selection]?.removeAll { received.contains($0.id) }
            for id in received { outgoingStates.removeValue(forKey: id) }
            recordFormalMessageActivity(sessionID: selection, messages: items)
        }
        if previous != messages { messageRevision += 1 }
    }
    var before: String?
    var capabilities: ClientSessionCapabilities? {
        didSet {
            if capabilities?.composer == false { composerConfiguration = nil }
        }
    }
    private(set) var lastOpenedMobileWorkerSessionID: String?
    private var lastOpenedMobileTaskScope: String?

    // Retain the preferences key. Only a fresh inventory can bind this worker to a runtime row.
    func restoreMobileTask(_ connection: PadConnection, defaults: UserDefaults) {
        let scope = connection.serverID + "|" + (connection.deviceID ?? "")
        guard scope != lastOpenedMobileTaskScope else { return }
        lastOpenedMobileTaskScope = scope
        lastOpenedMobileWorkerSessionID = connection.serverID.isEmpty || (connection.deviceID ?? "").isEmpty
            ? nil : defaults.string(forKey: "corptie.phone.lastTask." + scope)
    }

    func rememberOpenedMobileTask(_ connection: PadConnection, sessionID: String, defaults: UserDefaults? = nil) {
        guard let workerSessionID = sessionsByID[sessionID]?.workerSessionId, sessionIDByWorkerSessionID[workerSessionID] == sessionID else { return }
        let scope = connection.serverID + "|" + (connection.deviceID ?? "")
        guard lastOpenedMobileWorkerSessionID != workerSessionID || lastOpenedMobileTaskScope != scope else { return }
        lastOpenedMobileWorkerSessionID = workerSessionID
        lastOpenedMobileTaskScope = scope
        if !connection.serverID.isEmpty, connection.deviceID?.isEmpty == false {
            defaults?.set(workerSessionID, forKey: "corptie.phone.lastTask." + scope)
        }
    }

    func previousMobileTaskSession(_ connection: PadConnection) -> String? {
        guard lastOpenedMobileTaskScope == connection.serverID + "|" + (connection.deviceID ?? ""),
              let workerSessionID = lastOpenedMobileWorkerSessionID, let sessionID = sessionIDByWorkerSessionID[workerSessionID],
              let task = shortcutTaskByID[workerSessionID], !task.archived, task.deletionStatus == nil,
              task.logicalSessionId != nil, activitySession(for: task)?.id == sessionID else { return nil }
        return sessionID
    }
    var capabilityRefreshRevision = 0
    var stoppingSessions = Set<String>()
    var stopSubmissionInFlight: Bool { selection.map { stoppingSessions.contains($0) } ?? false }
    @ObservationIgnored var deferredStopDeliveries = Set<String>()
    @ObservationIgnored var capabilityRequestToken: UUID?
    @ObservationIgnored var capabilityRequestKey: String?
    @ObservationIgnored var verifiedCapabilityKey: String?
    /// Usage of the selected Session; re-read once per timeline change, never per frame.
    /// Transient display projection for the selected Session. This is not
    /// Workspace-owned persistence; context and provider/model quota retain
    /// their separate identities in the payload and caches below.
    var selectedSessionUsage: ClientSessionUsage?
    @ObservationIgnored private var usageRevision: Int?
    /// Account quota belongs to the provider/model, not to a Session timeline.
    /// Context remains Session-scoped. Keep this small and outside observation;
    /// only the selected usage projection invalidates the status row.
    @ObservationIgnored private var accountUsageCache = ClientAccountUsageCache()

    func applyUsage(_ incoming: ClientSessionUsage?, authoritative: Bool = false) {
        let projected = accountUsageCache.project(incoming, authoritative: authoritative)
        if selectedSessionUsage != projected { selectedSessionUsage = projected }
    }
    var composerConfiguration: ClientComposerConfiguration?
    let composerReasoningChanges = ComposerReasoningChanges()
    var commandCatalog: ClientConversationCommandCatalog?
    @ObservationIgnored private var composerWaiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    var configuringComposer = false
    private var permissionWrite: UUID?
    var savingPermissions: Bool { permissionWrite != nil }
    var composerGeneration = 0
    var importingImagesForSession: String?
    private(set) var isLoadingDetail = false
    private(set) var isLoadingEarlier = false
    var historyRestorationAnchor: String?

    /// The same resident-repository boundary used by macOS: realtime owns all
    /// Session timelines, while selection only projects one resident state.
    @ObservationIgnored private var timelineRepository = ClientTimelineRepository(capacity: 48)

    var realtimeResumeRevisions: [String: Int] {
        var result: [String: Int] = [:]
        for id in timelineRepository.sessionIDs {
            if let revision = timelineRepository.peek(sessionID: id)?.revision { result[id] = revision }
        }
        if let selection, let revision = lastTimelineRevision { result[selection] = revision }
        // Selection is pinned; never displace its cursor if aliases fill the cache.
        if result.count > 48 {
            for id in result.keys.sorted() where id != selection {
                result.removeValue(forKey: id)
                if result.count <= 48 { break }
            }
        }
        return result
    }

    func saveResidentState(for sessionID: String) {
        var state = ClientResidentTimeline(
            messages: messages,
            before: before,
            revision: lastTimelineRevision,
            capabilities: capabilities,
            usage: selectedSessionUsage,
            composer: composerConfiguration
        )
        if let syncPageRevision, let syncExecutionStatus {
            state.syncPage = (syncPageRevision, syncTurn, syncExecutionStatus)
        }
        timelineRepository.store(state, for: sessionID)
    }

    func prepareTimelineScope(_ connection: PadConnection) {
        prepareDeletedMessageScope(connection)
        guard let deviceID = connection.deviceID, !connection.serverID.isEmpty else { return }
        let scope = connection.inventoryScope ?? (connection.serverID + "|" + deviceID)
        guard residentTimelineScope != scope else { return }
        if residentTimelineScope != nil {
            controlPages.removeAll()
            directControlSnapshot = nil
            controlResourceRevision = nil
            hasReceivedRealtimeState = false
            realtimeStateRevision = 0
            inventoryComplete = false
            timelineRepository = ClientTimelineRepository(capacity: 48)
            resetSessionSync(for: selection)
            disclosuresBySession.removeAll()
            automationDisclosures.removeAll()
            navigationEpoch = UUID()
            navigationMessages = nil; navigationBefore = nil
            messages = []; before = nil; lastTimelineRevision = nil; capabilities = nil
            messageRevision += 1
        }
        residentTimelineScope = scope
    }

    func hasAuthoritativeMessage(_ messageID: String, sessionID: String) -> Bool {
        if selection == sessionID { return messages.contains { $0.id == messageID } }
        return timelineRepository.state(for: sessionID)?.messages.contains { $0.id == messageID } == true
    }

    private func residentKey(for sessionID: String) -> String? {
        if timelineRepository.peek(sessionID: sessionID) != nil { return sessionID }
        let normalized = normalizedSessionID(sessionID)
        return timelineRepository.sessionIDs.first { normalizedSessionID($0) == normalized }
    }

    private func normalizedSessionID(_ id: String) -> String {
        for prefix in ["codex:", "logical:", "session:", "pty:", "task:"] where id.hasPrefix(prefix) {
            return String(id.dropFirst(prefix.count))
        }
        return id
    }

    func effectiveRecordedFormalMessageActivity(for sessionID: String) -> String {
        let raw = recordedFormalMessageActivityBySession[sessionID] ?? ""
        let normalized = recordedFormalMessageActivityBySession[normalizedSessionID(sessionID)] ?? ""
        return max(raw, normalized)
    }

    func phoneMessageTime(_ session: ClientSession) -> String {
        max(effectiveRecordedFormalMessageActivity(for: session.id), session.lastMessageAt ?? "")
    }

    func sessionSortTime(_ session: ClientSession) -> String {
        max(effectiveRecordedFormalMessageActivity(for: session.id), session.sortAt ?? "")
    }

    func orderedSessions(_ items: [ClientSession], sort: PadOutlineSort) -> [ClientSession] {
        sort.ordered(items, id: { $0.id }, title: { $0.title },
                     sortAt: { sessionSortTime($0) }, pinned: { $0.pinned })
    }

    func recordFormalMessageActivity(sessionID: String, messages: [ClientMessage]) {
        var latestDate = ""
        for message in messages where ConversationPresentationKind.isFormalMessage(
            type: message.type,
            presentationRole: message.presentationRole
        ) {
            if let createdAt = message.createdAt, !createdAt.isEmpty {
                if createdAt > latestDate { latestDate = createdAt }
            }
        }
        if !latestDate.isEmpty {
            recordFormalMessageActivity(sessionID: sessionID, timestamp: latestDate)
        }
    }

    func recordFormalMessageActivity(sessionID: String, timestamp: String) {
        guard !timestamp.isEmpty else { return }
        let current = effectiveRecordedFormalMessageActivity(for: sessionID)
        guard timestamp > current else { return }
        recordedFormalMessageActivityBySession[sessionID] = timestamp
        let normalized = normalizedSessionID(sessionID)
        if normalized != sessionID {
            recordedFormalMessageActivityBySession[normalized] = timestamp
        }
        propagateSessionActivity(sessionID: sessionID, timestamp: timestamp)
    }

    private func propagateSessionActivity(sessionID: String, timestamp: String) {
        let normalized = normalizedSessionID(sessionID)
        let session = sessionsByID[sessionID] ?? sessionsByID[normalized]
            ?? sessions.first { normalizedSessionID($0.id) == normalized }

        // A timeline can lead the inventory. Project discussions and personal
        // chats have no task whose timestamp could invalidate the projection.
        if timestamp > (session?.sortAt ?? "") { outlineRevision &+= 1 }
        if let session, let projectID = session.projectId {
            latestSessionActivityByProject[projectID] = max(latestSessionActivityByProject[projectID] ?? "", timestamp)
            if let worker = session.workerSessionId, let task = shortcutTaskByID[worker],
               activitySession(for: task)?.id == session.id {
                latestSessionActivityByTask[worker] = max(latestSessionActivityByTask[worker] ?? "", timestamp)
                return
            }
            if session.sessionKind == "projectChat" { return }
        }
        for task in tasks {
            let matches = task.logicalSessionId == sessionID
                || normalizedSessionID(task.logicalSessionId ?? "") == normalized
                || sessionIDByWorkerSessionID[task.id] == sessionID
                || normalizedSessionID(sessionIDByWorkerSessionID[task.id] ?? "") == normalized
                || (task.logicalSessionId != nil && session?.logicalSessionId == task.logicalSessionId)
                || (task.currentSessionId == sessionID && activitySession(for: task)?.id == sessionID)
            if matches {
                latestSessionActivityByTask[task.id] = max(latestSessionActivityByTask[task.id] ?? "", timestamp)
                latestSessionActivityByProject[task.projectId] = max(latestSessionActivityByProject[task.projectId] ?? "", timestamp)
            }
        }
        guard session?.isPersonalChat == true else { return }
        let updatedIndependent = orderedSessions(independentSessions, sort: .updated)
        if independentSessions != updatedIndependent {
            independentSessions = updatedIndependent
        }
    }

    func isSelectedTimeline(_ sessionID: String) -> Bool {
        guard let selection else { return false }
        if selection == sessionID || capabilities?.sessionId == sessionID { return true }
        return normalizedSessionID(selection) == normalizedSessionID(sessionID)
    }

    private func authorityScope(_ connection: PadConnection) -> String {
        "\(connection.serverID)|\(connection.deviceID ?? "")|\(connection.recoveryRevision)"
    }

    private func presentationScope(_ connection: PadConnection) -> String {
        "\(authorityScope(connection))|\(connection.address)|\(connection.canWriteWorkspace)|\(connection.deliveryTransportGeneration)"
    }

    func synchronizeTimelineAuthorityScope(_ connection: PadConnection) {
        let scope = authorityScope(connection)
        guard timelineAuthorityScope != scope else { return }
        authoritativeTimelineSessionIDs.removeAll(keepingCapacity: true)
        accountUsageCache = ClientAccountUsageCache()
        timelineAuthorityScope = scope
    }

    func selectedTimelineIsAuthoritative(_ connection: PadConnection) -> Bool {
        synchronizeTimelineAuthorityScope(connection)
        guard let selection else { return false }
        return authoritativeTimelineSessionIDs.contains(normalizedSessionID(selection))
    }

    func markTimelineAuthoritative(_ connection: PadConnection, sessionIDs: [String]) {
        synchronizeTimelineAuthorityScope(connection)
        let normalized = Set(sessionIDs.map(normalizedSessionID).filter { !$0.isEmpty })
        if !normalized.isSubset(of: authoritativeTimelineSessionIDs),
           authoritativeTimelineSessionIDs.count + normalized.count > 48 {
            authoritativeTimelineSessionIDs.removeAll(keepingCapacity: true)
        }
        authoritativeTimelineSessionIDs.formUnion(normalized)
    }

    func applyBackgroundTimeline(_ snapshot: ClientTimelineSnapshot) {
        recordFormalMessageActivity(sessionID: snapshot.sessionId, messages: snapshot.messages.items)
        let key = residentKey(for: snapshot.sessionId) ?? snapshot.sessionId
        _ = timelineRepository.apply(snapshot, sessionKey: key)
    }

    @discardableResult
    func applyBackgroundTimeline(_ delta: ClientTimelineDelta) -> Bool {
        let deltaMessages = delta.changes.compactMap(\.item)
        recordFormalMessageActivity(sessionID: delta.sessionId, messages: deltaMessages)
        guard let key = residentKey(for: delta.sessionId) else { return false }
        switch timelineRepository.apply(delta, sessionKey: key) {
        case .applied, .duplicate:
            clearDeletedOutgoing(delta, sessionKey: key)
            return true
        case .requiresSnapshot: return false
        }
    }

    /// A revision gap is exceptional (for example an SSE buffer overflow).
    /// Repair only that background Session; normal background delivery is push-only.
    func repairBackgroundTimeline(_ connection: PadConnection, sessionID: String) async {
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let caps = try await api.capabilities(sessionId: sessionID)
            guard caps.readMessages else { return }
            let page = try await api.messages(sessionId: caps.sessionId)
            recordFormalMessageActivity(sessionID: caps.sessionId, messages: page.items)
            timelineRepository.store(ClientResidentTimeline(
                messages: page.items,
                before: page.nextBefore,
                revision: page.revision,
                capabilities: caps,
                usage: nil,
                composer: nil
            ), for: caps.sessionId)
        } catch {
            // The next server snapshot remains authoritative; a background
            // repair must never disturb the currently visible conversation.
        }
    }

    func observeSessionPage(_ connection: PadConnection, id: String, client injected: SessionSyncClient? = nil) async {
        guard selection == id else { return }
        syncStatus = .synchronizing
        isLoadingDetail = !selectedTimelineReady
        if !connection.canWriteWorkspace {
            guard messages.isEmpty, let cacheScope = connection.inventoryScope, sessionsByID[id] != nil else {
                isLoadingDetail = false
                return
            }
            let cached = await connection.offlinePage(id: id)
            guard !Task.isCancelled, selection == id, cacheScope == connection.inventoryScope,
                  !connection.canWriteWorkspace else { return }
            if let cached, let page = try? await Task.detached(priority: .userInitiated, operation: {
                try SessionSyncPagePresentation(cached)
            }).value {
                guard !Task.isCancelled, selection == id, cacheScope == connection.inventoryScope else { return }
                applySyncPage(page, update: cached, connection: connection)
            }
            isLoadingDetail = false
            return
        }
        let scope = connection.automationNotificationScope
        let client: SessionSyncClient
        if let injected { client = injected } else { client = await connection.sessionSyncClient() }
        let handle = await client.openSession(id)
        guard !Task.isCancelled, selection == id, scope == connection.automationNotificationScope else {
            await handle.close()
            return
        }
        syncHandle = handle
        func isCurrent() -> Bool {
            !Task.isCancelled && syncHandle === handle && selection == id
                && scope == connection.automationNotificationScope
        }
        func present(_ update: SessionViewUpdate) async {
            do {
                let page = try await Task.detached(priority: .userInitiated) {
                    try SessionSyncPagePresentation(update)
                }.value
                guard isCurrent() else { return }
                applySyncPage(page, update: update, connection: connection)
            } catch {
                guard isCurrent() else { return }
                reportConversationReadFailure(error, operation: .messages)
                syncStatus = .failed(conversationNotice.isEmpty ? "消息加载失败" : conversationNotice)
                isLoadingDetail = false
            }
        }

        // Each published update already contains all committed changes. During
        // catch-up, keep only the latest one for a fixed interval. New frames
        // must not postpone the deadline or block queue and access changes.
        var pendingPage: SessionViewUpdate?
        var flush: Task<Void, Never>?
        func coalesce(_ update: SessionViewUpdate) {
            pendingPage = update
            guard flush == nil else { return }
            flush = Task { @MainActor in
                repeat {
                    do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
                    guard isCurrent(), let latest = pendingPage else { return }
                    pendingPage = nil
                    await present(latest)
                    guard !Task.isCancelled else { return }
                } while pendingPage != nil
                flush = nil
            }
        }

        for await update in handle.updates {
            guard isCurrent() else { break }
            if update.status == .removed || update.status == .authenticationRequired {
                clearSelectionState()
                conversationNotice = update.status == .removed ? "无法访问该会话" : "请重新连接账户"
                break
            }
            messageQueue.receive(update)
            let continuous = syncStatus == .live && update.status == .live
            if update.status != .live, syncStatus != update.status { syncStatus = update.status }
            if (update.status == .synchronizing || update.status == .reconnecting),
               let revision = update.revision, let displayed = syncPageRevision {
                syncActivity = update.status == .synchronizing ? "正在同步" : "正在重新连接"
                // A fresh subscription can start from an older checkpoint.
                // Only the live host can confirm a rebase to a lower cursor.
                if (revision.utf8.count, revision) < (displayed.utf8.count, displayed) { continue }
                if !isLoadingEarlier, update.before == before,
                   update.stoppingTurnID == syncStoppingTurnID, update.rejectedCommands.isEmpty {
                    if revision == displayed { continue }
                    if update.activeTurnID == syncActiveTurnID {
                        coalesce(update)
                        continue
                    }
                }
            }
            // First page, turn transitions and caughtUp supersede any batch,
            // including a projection still being prepared off the main actor.
            if let task = flush {
                task.cancel()
                flush = nil
                pendingPage = nil
            }
            if let error = update.status.pageLoadError {
                // A failed subscription retains its last valid commit. Access
                // revocation is handled above and never reaches this path.
                if let revision = update.revision,
                   syncPageRevision.map({ ($0.utf8.count, $0) < (revision.utf8.count, revision) }) ?? true {
                    await present(update)
                    guard isCurrent() else { break }
                }
                isLoadingDetail = false
                syncActivity = error
                if !displayEntries.isEmpty {
                    reportNoticeError(error)
                    conversationNoticeOperation = .messages
                }
                break
            }
            if continuous, update.onlyQueueChanged(after: syncPageRevision), update.before == before,
               update.stoppingTurnID == syncStoppingTurnID {
                syncPageRevision = update.revision
                lastTimelineRevision = update.revision.flatMap(Int.init)
                continue
            }
            if continuous, applyVisibleTextChange(update) { continue }
            await present(update)
        }
        flush?.cancel()
        if syncHandle === handle { syncHandle = nil }
        await handle.close()
    }

    private func applyVisibleTextChange(_ update: SessionViewUpdate) -> Bool {
        guard let change = update.textChange(after: syncPageRevision), update.stoppingTurnID == syncStoppingTurnID,
              update.before == before,
              !isNavigatingHistory, let selection, projectedSessionID == selection,
              outgoingMessages[selection]?.isEmpty != false, deletedMessageIDs[selection]?.isEmpty != false,
              messages.indices.contains(change.index), projectedMessages.indices.contains(change.index) else { return false }
        let (index, updated, revision) = change
        let key = "message:" + updated.id
        guard messages[index].id == updated.id, projectedMessages[index].id == updated.id,
              let position = displayEntries.firstIndex(where: { $0.id == key }),
              case .message(let previous) = displayEntries[position].kind,
              previous.type == "agentMessage", !previous.text.isEmpty,
              displayEntries[position].mediaItems.isEmpty else { return false }
        var row = messages[index]
        row.text = updated.text
        applyingTextChange = true
        messages[index] = row
        applyingTextChange = false
        projectedMessages[index] = row
        let old = displayEntries[position]
        let entry = ConversationEntry(kind: .message(row), processReplyCompleted: old.processReplyCompleted,
                                      processReplyState: old.processReplyState, processFailureDetail: old.processFailureDetail,
                                      processRowIdentity: old.processRowIdentity, replyStartedAt: old.replyStartedAt,
                                      executionTurn: old.executionTurn)
        displayEntries[position] = entry
        displayEntryByID[key] = entry
        if position == displayEntries.count - 1 { tailDisplayRevision &+= 1 }
        syncPageRevision = revision
        lastTimelineRevision = Int(revision)
        messageRevision += 1
        saveResidentState(for: selection)
        return true
    }

    func applySyncPage(_ page: SessionSyncPagePresentation, update: SessionViewUpdate, connection: PadConnection) {
        guard let id = selection, update.sessionID == id else { return }
        syncActivity = page.activity
        guard let revision = update.revision else { return }
        syncTurn = page.currentTurn
        syncActiveTurnID = page.activeTurnID
        syncStoppingTurnID = update.stoppingTurnID
        syncExecutionStatus = page.executionStatus
        let windowChanged = syncPageRevision != revision || before != update.before
        syncPageRevision = revision
        if let summary = sessionsByID[id] { applyTerminalHint(summary) }
        let contentChanged = messages != page.messages
        if contentChanged {
            messages = page.messages
            messageRevision += 1
            recordFormalMessageActivity(sessionID: id, messages: messages)
        }
        before = update.before
        lastTimelineRevision = Int(revision)
        isLoadingDetail = false
        if update.status == .live {
            if syncStatus != .live { syncStatus = .live }
            clearConversationReadNotice(.messages)
            markTimelineAuthoritative(connection, sessionIDs: [id])
        }
        if windowChanged || contentChanged { saveResidentState(for: id) }
    }

    private func resetSessionSync(for id: String?) {
        syncStatus = .synchronizing
        messageQueue = ClientMessageQueueState(sessionID: id ?? "")
        syncTurn = nil
        syncExecutionStatus = nil
        syncActivity = nil
        syncActiveTurnID = nil
        syncStoppingTurnID = nil
        syncPageRevision = nil
        syncHandle = nil
    }

    func selectSession(from oldID: String?, to newID: String?) {
        holdsReadingWindow = false
        capabilityRequestToken = nil
        capabilityRequestKey = nil
        verifiedCapabilityKey = nil
        usageRevision = nil
        if let oldID {
            visibleMessageLimits[oldID] = visibleMessageLimit
            saveResidentState(for: oldID)
            disclosuresBySession[oldID] = automationDisclosures.isEmpty ? nil : automationDisclosures
            let resident = Set(timelineRepository.sessionIDs)
            disclosuresBySession = disclosuresBySession.filter { resident.contains($0.key) }
        }
        resetSessionSync(for: newID)
        automationDisclosures = newID.flatMap { disclosuresBySession[$0] } ?? []
        timelineRepository.pinSessions(Set([newID].compactMap { $0 }))
        commandConfirmation = nil
        timelineGeneration += 1
        composerGeneration += 1
        configuringComposer = false
        permissionWrite = nil
        status = ""
        conversationNotice = ""
        navigationEpoch = UUID()
        navigationMessages = nil; navigationBefore = nil
        historyRestorationAnchor = nil
        isLoadingEarlier = false
        visibleMessageLimit = newID.flatMap { visibleMessageLimits[$0] } ?? Self.initialDisplayWeight

        if let newID, let cached = timelineRepository.state(for: newID) {
            syncPageRevision = cached.syncPage?.revision
            syncTurn = cached.syncPage?.turn
            syncExecutionStatus = cached.syncPage?.executionStatus
            messages = cached.messages
            before = cached.before
            lastTimelineRevision = cached.revision
            capabilities = cached.capabilities
            applyUsage(cached.usage)
            composerConfiguration = cached.composer
            isLoadingDetail = cached.revision == nil && cached.messages.isEmpty
            refreshDisplayEntries()
        } else {
            messages = []
            before = nil
            lastTimelineRevision = nil
            capabilities = nil
            selectedSessionUsage = nil
            composerConfiguration = nil
            isLoadingDetail = (newID != nil)
            refreshDisplayEntries()
        }
    }
    var drafts: [String: String] = [:] {
        didSet {
            for id in Set(oldValue.keys).union(drafts.keys) where oldValue[id] != drafts[id] {
                draftRevisions[id, default: 0] += 1
            }
        }
    }
    private var draftRevisions: [String: Int] = [:]
    private struct SubmissionSnapshot {
        let sessionID: String
        let textRevision: Int
        let imageIDs: [UUID]
        let mentions: [String]
    }
    private var submissions: [String: SubmissionSnapshot] = [:]
    var draftImages: [String: [ClientDraftImage]] = [:]
    // Audio stays in memory until the normal outbox owns the whole message.
    @ObservationIgnored private var voiceDrafts: [String: ComposerVoiceDraft] = [:]

    func voiceDraft(_ connection: PadConnection, sessionID: String) -> ComposerVoiceDraft {
        let key = connection.automationNotificationScope + "|" + sessionID
        if let existing = voiceDrafts[key] { return existing }
        let draft = ComposerVoiceDraft()
        voiceDrafts[key] = draft
        return draft
    }
    var draftMentions: [String: [ClientDraftMention]] = [:]
    private(set) var statusError: ConversationErrorRecord?
    private(set) var noticeError: ConversationErrorRecord?
    var status = "" {
        didSet { statusError = nil }
    }
    var conversationNotice = "" {
        didSet { conversationNoticeOperation = nil; noticeError = nil }
    }

    func reportStatusError(_ message: String) {
        status = message
        statusError = ConversationErrorRecord(localMessage: message)
    }

    func reportNoticeError(_ message: String) {
        conversationNotice = message
        noticeError = ConversationErrorRecord(localMessage: message)
    }
    @ObservationIgnored private var conversationNoticeOperation: PadConversationReadOperation?
    private static let noticeLog = Logger(subsystem: "com.corptie.mobile", category: "ConversationNotice")

    func reportConversationReadFailure(_ error: Error, operation: PadConversationReadOperation) {
        if error is CancellationError || (error as? URLError)?.code == .cancelled { return }
        let isTransportFailure = Self.isTransientConversationTransportFailure(error)
        Self.noticeLog.info("Conversation request failed: operation=\(operation.rawValue, privacy: .public), transport=\(isTransportFailure, privacy: .public)")
        // A failed optional/bootstrap read is not evidence that the working
        // realtime stream or the user's send failed. Connection UI owns recovery.
        if isTransportFailure, operation != .updateComposer {
            clearConversationReadNotice(operation)
            return
        }
        let explanation: String
        if isTransportFailure { explanation = "连接暂时不可用，请重试。" }
        else if error is ClientServiceFailure || error is DevicePairingFailure {
            explanation = PadConnection.explain(error)
        } else if let failure = error as? ClientConnectionError, case .httpStatus = failure {
            explanation = PadConnection.explain(error)
        } else { explanation = "服务端未返回有效结果，请重试。" }
        reportNoticeError("\(operation.rawValue)失败：\(explanation)")
        conversationNoticeOperation = operation
    }

    func clearConversationReadNotice(_ operation: PadConversationReadOperation) {
        guard conversationNoticeOperation == operation else { return }
        conversationNotice = ""
    }

    static func isTransientConversationTransportFailure(_ error: Error) -> Bool {
        if let error = error as? CloudRelayTransportError { return error == .disconnected }
        if let error = error as? URLError {
            return [.timedOut, .networkConnectionLost, .notConnectedToInternet,
                    .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed,
                    .internationalRoamingOff, .dataNotAllowed].contains(error.code)
        }
        return false
    }
    var liveStatus = "正在连接实时更新"
    var realtimeConnected = false
    var realtimeReconnectFailed = false
    var realtimePausedAt: Date?
    private(set) var hasReceivedRealtimeState = false
    var messageRevision = 0
    var controlRevision = 0
    var controlPages: [ClientControlKind: ClientControlUpdate] = [:]
    var controlResourceRevision: Int?
    var directControlSnapshot: ClientControlSnapshot?
    var realtimeStateRevision = 0
    var scrollRequest = 0
    var timelineGeneration = 0
    @ObservationIgnored private var inventoryLoading = false
    var inventoryGeneration = 0
    var realtimeGeneration: UUID?
    var inventoryDirty = false
    var refreshWorker: Task<Void, Never>?
    var pending: PendingCommand?
    var pushedReceipt: ClientCommandReceipt?
    var pushedReceiptRevision = 0
    var commandConfirmation: CommandConfirmation?
    var automaticReconciliationActive = false
    @ObservationIgnored private var reconciliationRun: UUID?
    @ObservationIgnored private var receiptReadInFlight = false
    @ObservationIgnored let messageOutbox: ReliableMessageOutbox
    @ObservationIgnored let quickMessageCache: ClientQuickMessageCache
    @ObservationIgnored let messageDeliveryLifetime = PadMessageDeliveryLifetime()
    @ObservationIgnored private var residentTimelineScope: String?
    /// Disk/resident timelines are display caches, never proof that the current
    /// server connection supplied a complete latest window.
    @ObservationIgnored private var timelineAuthorityScope = ""
    @ObservationIgnored private var authoritativeTimelineSessionIDs: Set<String> = []
    @ObservationIgnored var unsavedOutgoingMessages: [String: ReliableOutgoingMessage] = [:]
    var outboxSaving = false
    var cancellingQueuedMessages: Set<String> = []
    var deliveryRevision = 0
    private let defaults: UserDefaults
    @ObservationIgnored private let initialStateRecoveryDelay: Duration
    let botExpansion: PadBotExpansion

    init(
        defaults: UserDefaults = .standard,
        initialStateRecoveryDelay: Duration = .seconds(2),
        messageOutbox: ReliableMessageOutbox = ReliableMessageOutbox(),
        quickMessageCache: ClientQuickMessageCache = .shared
    ) {
        self.defaults = defaults
        self.initialStateRecoveryDelay = initialStateRecoveryDelay
        botExpansion = PadBotExpansion(defaults: defaults)
        self.messageOutbox = messageOutbox
        self.quickMessageCache = quickMessageCache
        pending = defaults.data(forKey: "pendingCommand").flatMap { try? JSONDecoder().decode(PendingCommand.self, from: $0) }
    }

    /// Load the complete inventory once if the stream stays open without delivering it.
    /// HTTP data can populate the list but cannot confirm a live subscription.
    func scheduleInitialStateRecovery(_ connection: PadConnection) -> Task<Void, Never>? {
        guard !inventoryComplete, !hasReceivedRealtimeState else { return nil }
        return Task { @MainActor [weak self] in
            guard let self else { return }
            do { try await Task.sleep(for: self.initialStateRecoveryDelay) } catch { return }
            guard !Task.isCancelled, connection.connected, !self.hasReceivedRealtimeState else { return }
            self.liveStatus = "实时连接已建立，正在恢复清单"
            await self.inventory(connection)
            guard !Task.isCancelled, connection.connected, !self.hasReceivedRealtimeState else { return }
            self.liveStatus = connection.notice.isEmpty ? "实时连接已建立，正在同步数据" : "清单同步失败，正在自动重试"
        }
    }

    func restoreInventory(_ connection: PadConnection) async {
        guard let scope = connection.inventoryScope, restoredScope != scope else { return }
        if restoredScope != nil { clearInventory() }
        let generation = inventoryGeneration
        do {
            let cached = try await ClientInventoryStore.shared.load(scope: scope)
            guard generation == inventoryGeneration, connection.inventoryScope == scope,
                  !hasReceivedRealtimeState else { return }
            restoredScope = scope
            guard let cached else { return }
            try applyInventory(cached)
            hasReceivedRealtimeState = false
        } catch {
            ClientFailureDiagnostics.log(error, operation: "inventory.restore")
        }
    }

    func clearInventory() {
        restoredScope = nil
        needsInventoryReset = false
        inventoryGeneration += 1
        selection = nil
        timelineRepository = ClientTimelineRepository(capacity: 48)
        projects = []; sessions = []; tasks = []
        recordedFormalMessageActivityBySession = [:]
        submittedReadSequences = [:]
        inventoryComplete = false
        hasReceivedRealtimeState = false
        realtimeStateRevision = 0
        rebuildGroups()
    }

    func receiveInventory(_ delta: ClientInventoryDelta, connection: PadConnection) async throws {
        let previous = realtimeStateRevision
        let removed = delta.reset ? Set(sessionsByID.keys).subtracting(delta.upserts.sessions.map(\.id))
                                  : Set(delta.deletes.sessions)
        try applyInventory(delta)
        for id in removed { timelineRepository.remove(id) }
        guard let scope = connection.inventoryScope, delta.reset || previous != delta.revision else { return }
        restoredScope = scope
        if !removed.isEmpty { await connection.discardMessages(removed, scope: scope) }
        guard connection.inventoryScope == scope, delta.reset || !needsInventoryReset else { return }
        do {
            try await ClientInventoryStore.shared.apply(delta, scope: scope)
            if restoredScope == scope { needsInventoryReset = false }
        } catch {
            ClientFailureDiagnostics.log(error, operation: "inventory.commit")
            // SQLite rolled back both rows and cursor. Rebase on the next stream.
            if restoredScope == scope { needsInventoryReset = true }
        }
    }

    func applyInventory(_ delta: ClientInventoryDelta) throws {
        try delta.validate(after: realtimeStateRevision)
        let previous = selection.flatMap(detailSession)
        defer { refreshPermissionsIfChanged(from: previous) }
        inventoryGeneration += 1
        inventoryComplete = true
        hasReceivedRealtimeState = true
        realtimeStateRevision = delta.revision
        if applySessionUpdates(delta) { return }
        let nextProjects = delta.applying(\.projects, removing: \.projects, to: projects)
        let nextTasks = delta.applying(\.workerSessions, removing: \.workerSessions, to: tasks)
        let nextSessions = delta.applying(\.sessions, removing: \.sessions, to: sessions, prependInsertions: true)
        guard nextProjects != nil || nextTasks != nil || nextSessions != nil else { return }
        if let nextProjects { projects = nextProjects }
        if let nextTasks { tasks = nextTasks }
        if let nextSessions { sessions = nextSessions }
        if let selection, delta.deletes.sessions.contains(selection)
            || (delta.reset && !sessions.contains(where: { $0.id == selection || $0.logicalSessionId == selection })) {
            clearSelectionState()
            self.selection = nil
        }
        rebuildGroups()
    }

    @discardableResult
    func applyRealtimeState(_ snapshot: ClientStateSnapshot) -> Bool {
        guard snapshot.schemaVersion == 2, snapshot.revision >= realtimeStateRevision else { return false }
        let previous = selection.flatMap(detailSession)
        defer { refreshPermissionsIfChanged(from: previous) }
        hasReceivedRealtimeState = true
        realtimeStateRevision = snapshot.revision
        let residentSessionIDs = Set(snapshot.sessions.map(\.id))
        if let selection, !residentSessionIDs.contains(selection) {
            clearSelectionState()
            self.selection = nil
        }
        timelineRepository.retainActiveSessions(
            residentSessionIDs,
            pinnedSessionIDs: Set([selection].compactMap { $0 })
        )
        let projectsChanged = projects != snapshot.projects
        let tasksChanged = tasks != snapshot.workerSessions
        let sessionsChanged = sessions != snapshot.sessions
        let needsGroups = projectsChanged || tasksChanged || sessionsChanged || !inventoryComplete
        if projectsChanged { projects = snapshot.projects }
        if tasksChanged { tasks = snapshot.workerSessions }
        if sessionsChanged { sessions = snapshot.sessions }
        inventoryComplete = true
        if needsGroups { rebuildGroups() }
        return true
    }

    func applyRealtimeTimeline(_ snapshot: ClientTimelineSnapshot, connection: PadConnection? = nil) {
        guard snapshot.schemaVersion == 2 else { return }
        recordFormalMessageActivity(sessionID: snapshot.sessionId, messages: snapshot.messages.items)
        guard isSelectedTimeline(snapshot.sessionId) else {
            applyBackgroundTimeline(snapshot)
            return
        }
        clearConversationReadNotice(.messages)
        if let incoming = snapshot.usage { applyUsage(incoming) }
        applyLatestWindow(snapshot.messages.items, cursor: snapshot.messages.nextBefore, revision: snapshot.revision,
            authoritativeItemIDs: snapshot.messages.authoritativeItemIds,
            supplementalItemIDs: snapshot.messages.supplementalItemIds)
        // A fresh account and session context already arrived in this timeline window.
        if let usage = snapshot.usage, usage.accountFresh == true, usage.context != nil,
           usage.account != nil, isSelectedTimeline(usage.sessionId) {
            usageRevision = messageRevision
        }
        if let connection {
            markTimelineAuthoritative(connection, sessionIDs: [snapshot.sessionId, snapshot.messages.sessionId])
        }
        if let selection { saveResidentState(for: selection) }
        isLoadingDetail = false
        liveStatus = "实时连接正常"
    }

    @discardableResult
    func applyRealtimeTimeline(_ delta: ClientTimelineDelta) -> Bool {
        let deltaMessages = delta.changes.compactMap(\.item)
        recordFormalMessageActivity(sessionID: delta.sessionId, messages: deltaMessages)
        guard isSelectedTimeline(delta.sessionId) else {
            return applyBackgroundTimeline(delta)
        }
        guard let selection else { return false }
        saveResidentState(for: selection)
        guard case .applied(let state) = timelineRepository.apply(delta, sessionKey: selection) else {
            return delta.revision <= (lastTimelineRevision ?? 0)
        }
        clearConversationReadNotice(.messages)
        clearDeletedOutgoing(delta, sessionKey: selection)
        let previous = messages
        messages = state.messages
        applyUsage(state.usage)
        lastTimelineRevision = state.revision
        saveResidentState(for: selection)
        if previous != state.messages { messageRevision += 1 }
        return true
    }

    private func clearDeletedOutgoing(_ delta: ClientTimelineDelta, sessionKey: String) {
        let deleted = Set(delta.changes.filter { $0.operation == "delete" }.map(\.itemId))
        guard !deleted.isEmpty else { return }
        outgoingMessages[sessionKey]?.removeAll { deleted.contains($0.id) }
        for id in deleted { outgoingStates.removeValue(forKey: id) }
    }

    /// Reflect the confirmed change without resetting paged lists or overwriting a newer delta.
    func acceptMaintenanceBranch(_ branch: ClientProjectBranch, for project: ClientProject) {
        guard let index = projects.firstIndex(where: { $0.id == project.id }),
              projects[index].updatedAt == project.updatedAt else { return }
        projects[index].applyMaintenanceBranch(branch)
    }

    func inventory(_ connection: PadConnection) async {
        // Live writes are reflected by the revision stream. HTTP is only for
        // bootstrap or recovery, never a second read after every receipt.
        guard !inventoryLoading, connection.connected, !(realtimeConnected && hasReceivedRealtimeState) else { return }
        inventoryLoading = true
        defer { inventoryLoading = false }
        await connection.perform(independent: true) {
            try await refreshInventory(connection)
        }
    }

    /// Use separate namespaces here. detailSession accepts either kind of
    /// reference for navigation, which would let a row ID mask a logical ID.
    private func activitySession(for task: ClientWorkerSession) -> ClientSession? {
        guard let binding = TaskActivityBinding(workerSessionID: task.id, projectID: task.projectId,
            logicalSessionID: task.logicalSessionId, currentSessionID: task.currentSessionId,
            archived: task.archived, lifecycleState: task.lifecycleState, purpose: task.sessionPurpose, processingSource: task.processingSource)
        else { return nil }
        let session: ClientSession?
        switch binding.key {
        case .logical(let id): session = logicalSessionAliases[id].flatMap { sessionsByID[$0] }
        case .row(let id): session = sessionsByID[id]
        }
        guard let session,
              binding.matches(workerSessionID: session.workerSessionId, projectID: session.projectId, kind: session.sessionKind,
                              purpose: session.sessionPurpose, archived: session.archived,
                              lifecycleState: session.lifecycleState) else { return nil }
        return session
    }

    // Preview, status and display time can change without moving a row.
    // Membership, binding, BOT group and sort changes still reproject.
    private func applySessionUpdates(_ delta: ClientInventoryDelta) -> Bool {
        guard !delta.reset, delta.deletes.sessions.isEmpty, delta.deletes.workerSessions.isEmpty,
              delta.deletes.projects.isEmpty, delta.upserts.projects.isEmpty,
              delta.upserts.workerSessions.allSatisfy({ shortcutTaskByID[$0.id] == $0 }),
              modeReceipts.isEmpty else { return false }
        for row in delta.upserts.sessions {
            guard let old = sessionsByID[row.id], let index = sessionOffsets[row.id],
                  sessions.indices.contains(index), sessions[index].id == row.id,
                  old.projectId != nil || (old.isPersonalChat && old.roleId == row.roleId),
                  old.projectId == row.projectId, old.title == row.title,
                  old.workerSessionId == row.workerSessionId, old.logicalSessionId == row.logicalSessionId,
                  old.parentLogicalSessionId == row.parentLogicalSessionId, old.shadowOwnerSessionId == row.shadowOwnerSessionId,
                  old.lifecycleState == row.lifecycleState,
                  old.sessionKind == row.sessionKind, old.sessionPurpose == row.sessionPurpose,
                  old.archived == row.archived,
                  old.sortAt == row.sortAt, old.pinned == row.pinned,
                  old.processingSource == row.processingSource else { return false }
        }
        var chatsChanged = false
        var chatUnreadChanged = false
        for row in delta.upserts.sessions {
            guard let index = sessionOffsets[row.id], sessions[index] != row else { continue }
            sessions[index] = row
            sessionsByID[row.id] = row
            guard let project = row.projectId else {
                if !row.archived { chatsChanged = true }
                if unreadSessionIDs.contains(row.id) != isUnread(row) { chatUnreadChanged = true }
                continue
            }
            if row.sessionKind == "projectChat",
               let i = discussionsByProject[project]?.firstIndex(where: { $0.id == row.id }) {
                discussionsByProject[project]?[i] = row
            }
            updateUnread(row)
            if let worker = row.workerSessionId, let task = shortcutTaskByID[worker],
               activitySession(for: task)?.id == row.id {
                let previous = activityByWorkerSessionID[worker]
                let activity = TaskSessionActivity.resolve(hasBinding: true,
                    sessionExecutionStatus: row.executionStatus, taskExecutionStatus: task.executionStatus)
                executionByWorkerSessionID[worker] = row.executionStatus
                if previous != activity {
                    activityByWorkerSessionID[worker] = activity
                    if previous == .processing { processingCountByProject[project, default: 0] -= 1 }
                    if activity == .processing { processingCountByProject[project, default: 0] += 1 }
                    if processingCountByProject[project, default: 0] > 0 { processingProjectIDs.insert(project) }
                    else { processingProjectIDs.remove(project) }
                }
            }
        }
        if chatsChanged { independentSessions = independentSessions.map { sessionsByID[$0.id] ?? $0 } }
        if chatUnreadChanged { rebuildUnread() }
        return true
    }

    func rebuildGroups() {
        outlineRevision &+= 1
        sessionOffsets = Dictionary(sessions.enumerated().map { ($0.element.id, $0.offset) }, uniquingKeysWith: { _, last in last })
        processingCountByProject.removeAll(keepingCapacity: true)
        // Also filter tasks whose bound currentSessionId is known unavailable (session was archived by effectiveSessionArchivedSQL).
        sessionsByID = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        if !modeReceipts.isEmpty {
            modeReceipts = modeReceipts.filter { id, receipt in
                guard let session = sessionsByID[id], let current = ClientSessionSuperMode(session: session) else { return false }
                return receipt.mode.supersedes(current)
            }
        }
        logicalSessionAliases = ClientDetailNavigationPolicy.sessionAliases(sessions.map { (id: $0.id, logicalID: $0.logicalSessionId) })
        retireSyncedCreations()
        if let selection, !messages.isEmpty {
            let selected = detailSession(selection)
            if projectedChecklistOwnerID != (selected?.logicalSessionId ?? selection) || projectedChecklistWorkerSessionID != selected?.workerSessionId {
                refreshDisplayEntries()
            }
        }
        tasksByProject = Dictionary(grouping: tasks.filter { task in
            guard (task.sessionPurpose ?? .ordinary) == .ordinary, !task.archived else { return false }
            if let rowID = task.currentSessionId, !rowID.isEmpty,
               activitySession(for: task) == nil {
                return false
            }
            return true
        }, by: \.projectId)
        discussionsByProject = Dictionary(grouping: sessions.filter { $0.sessionKind == "projectChat" && $0.projectId != nil }, by: { $0.projectId! })
        let independent = orderedSessions(sessions.filter { $0.isPersonalChat && !$0.archived }, sort: .updated)
        if independentSessions != independent { independentSessions = independent }
        var execution: [String: String] = [:]
        var activity: [String: TaskSessionActivity] = [:]
        var resolvedSessionIDs: [String: String] = [:]
        var processing: Set<String> = []
        var latestByProject: [String: String] = [:]
        var latestActivityByTask: [String: String] = [:]
        for session in sessions where session.sessionPurpose != .coordinationShadow {
            // Include project discussions without letting shadow activity reorder workers.
            let messageAt = sessionSortTime(session)
            if !messageAt.isEmpty {
                if let projectID = session.projectId {
                    latestByProject[projectID] = max(latestByProject[projectID] ?? "", messageAt)
                }
                if let workerSessionID = session.workerSessionId {
                    latestActivityByTask[workerSessionID] = max(latestActivityByTask[workerSessionID] ?? "", messageAt)
                }
            }
        }
        for task in tasks {
            // A display-only row match must never populate navigation targets.
            let current = activitySession(for: task)
            if task.logicalSessionId?.isEmpty == false, let bound = current {
                let sessionID = bound.id
                resolvedSessionIDs[task.id] = sessionID
                let messageAt = sessionSortTime(bound)
                if !messageAt.isEmpty {
                    latestActivityByTask[task.id] = max(latestActivityByTask[task.id] ?? "", messageAt)
                    latestByProject[task.projectId] = max(latestByProject[task.projectId] ?? "", messageAt)
                }
            }
            if let taskActivity = latestActivityByTask[task.id], !taskActivity.isEmpty {
                latestByProject[task.projectId] = max(latestByProject[task.projectId] ?? "", taskActivity)
            }
            execution[task.id] = current?.executionStatus ?? task.executionStatus
            let resolved = TaskSessionActivity.resolve(hasBinding: current != nil,
                sessionExecutionStatus: current?.executionStatus, taskExecutionStatus: task.executionStatus)
            activity[task.id] = resolved
            if resolved == .processing {
                processing.insert(task.projectId)
                processingCountByProject[task.projectId, default: 0] += 1
            }
        }
        if latestSessionActivityByProject != latestByProject { latestSessionActivityByProject = latestByProject }
        if latestSessionActivityByTask != latestActivityByTask { latestSessionActivityByTask = latestActivityByTask }
        if executionByWorkerSessionID != execution { executionByWorkerSessionID = execution }
        if activityByWorkerSessionID != activity { activityByWorkerSessionID = activity }
        if sessionIDByWorkerSessionID != resolvedSessionIDs { sessionIDByWorkerSessionID = resolvedSessionIDs }
        if processingProjectIDs != processing { processingProjectIDs = processing }
        rebuildUnread()
    }

    private func updateUnread(_ row: ClientSession) {
        let unread = isUnread(row)
        guard unreadSessionIDs.contains(row.id) != unread else { return }
        guard let project = row.projectId else { rebuildUnread(); return }
        if unread { unreadSessionIDs.insert(row.id) } else { unreadSessionIDs.remove(row.id) }
        unreadCountByProject[project, default: 0] += unread ? 1 : -1
        if unreadCountByProject[project, default: 0] > 0 { unreadProjectIDs.insert(project) }
        else { unreadProjectIDs.remove(project) }
    }

    private func rebuildUnread() {
        unreadCountByProject.removeAll(keepingCapacity: true)
        var unreadSessions: Set<String> = []
        var unreadProjects: Set<String> = []
        var independent = false
        for session in sessions where isUnread(session) {
            unreadSessions.insert(session.id)
            if let projectID = session.projectId {
                unreadProjects.insert(projectID)
                unreadCountByProject[projectID, default: 0] += 1
            } else { independent = true }
        }
        if unreadSessionIDs != unreadSessions { unreadSessionIDs = unreadSessions }
        if unreadProjectIDs != unreadProjects { unreadProjectIDs = unreadProjects }
        if hasUnreadIndependentSessions != independent { hasUnreadIndependentSessions = independent }
    }

    /// Desktop rule plus the locally submitted receipt, so the dot clears on tap
    /// instead of waiting for the next inventory round-trip.
    func isUnread(_ session: ClientSession) -> Bool {
        let acknowledged = max(session.lastReadMessageSequence, submittedReadSequences[session.id] ?? 0)
        return SessionReadAttention.needsUserAttention(executionStatus: session.executionStatus,
            lastAgentMessageSequence: session.lastAgentMessageSequence, lastReadMessageSequence: acknowledged)
    }

    /// Mirrors macOS `markOpenedSessionRead`: submit once per new agent sequence while the
    /// conversation is open in an active scene; roll back the local mark on failure.
    func acknowledgeOpenedSession(_ connection: PadConnection, isActive: Bool) {
        acknowledgeSession(selection, connection: connection, isActive: isActive)
    }

    /// A list action sends the same receipt without changing the open conversation.
    func acknowledgeSession(_ id: String?, connection: PadConnection, isActive: Bool = true) {
        let scope = "\(connection.serverID)|\(connection.address)"
        if scope != readReceiptScope {
            readReceiptScope = scope
            submittedReadSequences = [:]
        }
        guard connection.canWriteWorkspace, isActive, let id, let session = sessionsByID[id],
              let sequence = SessionReadAttention.sequenceForOpenedSession(
                  lastAgentMessageSequence: session.lastAgentMessageSequence,
                  lastReadMessageSequence: session.lastReadMessageSequence,
                  alreadySubmittedSequence: submittedReadSequences[id]) else { return }
        submittedReadSequences[id] = sequence
        updateUnread(session)
        Task { [weak self] in
            do {
                let api = ClientSessionAPI(transport: try await connection.transport())
                _ = try await api.readReceipt(sessionId: id, throughSequence: sequence)
            } catch {
                guard let self, self.submittedReadSequences[id] == sequence, self.readReceiptScope == scope else { return }
                self.submittedReadSequences[id] = nil
                if let row = self.sessionsByID[id] { self.updateUnread(row) }
            }
        }
    }

    func sessionIsKnownUnavailable(_ id: String) -> Bool {
        inventoryComplete && sessionsByID[id] == nil
    }

    static func merge<T: Identifiable>(_ old: [T], _ new: [T]) -> [T] where T.ID == String {
        let replacements = Dictionary(new.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let existing = Set(old.map(\.id))
        return old.map { replacements[$0.id] ?? $0 } + new.filter { !existing.contains($0.id) }
    }

    /// Called only by an explicit navigation click. Latest stream state stays resident.
    func locateMessage(_ messageID: String, connection: PadConnection) async -> String? {
        guard let sessionID = selection else { return nil }
        let epoch = UUID()
        navigationEpoch = epoch
        let sourceID = "message:" + messageID
        let residentRow = resolveTimelineRowID(sourceID) ?? sourceID
        if displayEntryByID[residentRow] != nil { return revealAutomation(messageID, in: residentRow) }
        let scope = authorityScope(connection)
        let generation = timelineGeneration
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let page = try await api.messages(sessionId: capabilities?.sessionId ?? sessionID, around: messageID)
            guard !Task.isCancelled, selection == sessionID, navigationEpoch == epoch,
                  timelineGeneration == generation, authorityScope(connection) == scope else { return nil }
            return showNavigationWindow(page, target: messageID)
        } catch {
            guard !Task.isCancelled, selection == sessionID, navigationEpoch == epoch,
                  timelineGeneration == generation, authorityScope(connection) == scope else { return nil }
            reportConversationReadFailure(error, operation: .history)
            return nil
        }
    }

    @discardableResult
    func showNavigationWindow(_ page: ClientMessagePage, target: String) -> String? {
        guard page.items.count <= 31, page.items.contains(where: { $0.id == target }),
              Set(page.items.map(\.id)).count == page.items.count else { return nil }
        navigationMessages = page.items
        navigationBefore = page.nextBefore
        visibleMessageLimit = Self.initialDisplayWeight
        refreshDisplayEntries()
        clearConversationReadNotice(.history)
        let sourceID = "message:" + target
        return revealAutomation(target, in: resolveTimelineRowID(sourceID) ?? sourceID)
    }

    func returnToLatestMessages() {
        holdsReadingWindow = false
        navigationEpoch = UUID() // also invalidates a pending explicit around read
        guard isNavigatingHistory else { return }
        navigationMessages = nil; navigationBefore = nil
        visibleMessageLimit = Self.initialDisplayWeight
        refreshDisplayEntries()
    }

    func loadEarlierMessagesIfNeeded(_ connection: PadConnection) async {
        guard selection != nil, !isLoadingEarlier, !connection.busy else { return }
        if revealEarlierDisplayEntries() { return }
        guard (isNavigatingHistory ? navigationBefore : before) != nil else { return }
        isLoadingEarlier = true
        defer { isLoadingEarlier = false }
        await load(connection, older: true)
    }

    func load(_ connection: PadConnection, older: Bool = false) async {
        guard let id = selection, connection.canWriteWorkspace else { return }
        synchronizeTimelineAuthorityScope(connection)
        let expectedAuthorityScope = authorityScope(connection)
        let operation: PadConversationReadOperation = older ? .history : .messages
        clearConversationReadNotice(operation)
        if !older {
            timelineGeneration += 1
        }
        let generation = timelineGeneration
        let historyEpoch = navigationEpoch
        let historyWindow = isNavigatingHistory
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let caps: ClientSessionCapabilities
            if let existing = capabilities, older {
                caps = existing
            } else {
                caps = try await api.capabilities(sessionId: id)
            }
            guard !Task.isCancelled, selection == id, generation == timelineGeneration,
                  (!older || navigationEpoch == historyEpoch),
                  authorityScope(connection) == expectedAuthorityScope else { return }
            capabilities = caps
            guard caps.readMessages else {
                conversationNotice = "当前 Mac 后端没有提供消息读取能力。"
                if !older { markTimelineAuthoritative(connection, sessionIDs: [id, caps.sessionId]) }
                return
            }
            if older, !historyWindow, let handle = syncHandle, let cursor = before {
                let anchor = messages.first?.id
                _ = try await handle.loadEarlier(before: cursor)
                if syncHandle === handle { historyRestorationAnchor = anchor }
                return
            }
            let page = try await api.messages(sessionId: caps.sessionId, before: older ? (historyWindow ? navigationBefore : before) : nil)
            guard !Task.isCancelled, selection == id, generation == timelineGeneration,
                  (!older || navigationEpoch == historyEpoch),
                  authorityScope(connection) == expectedAuthorityScope else { return }
            clearConversationReadNotice(operation)
            if older && historyWindow {
                let anchorID = navigationMessages?.first?.id
                navigationMessages = Self.merge(page.items, navigationMessages ?? [])
                navigationBefore = page.nextBefore
                historyRestorationAnchor = anchorID
                refreshDisplayEntries()
            } else if older {
                let anchorID = messages.first?.id
                messages = Self.merge(page.items, messages)
                before = page.nextBefore
                historyRestorationAnchor = anchorID
            } else {
                applyLatestWindow(page.items, cursor: page.nextBefore, revision: page.revision,
                    authoritativeItemIDs: page.authoritativeItemIds,
                    supplementalItemIDs: page.supplementalItemIds)
                markTimelineAuthoritative(connection, sessionIDs: [id, caps.sessionId, page.sessionId])
                isLoadingDetail = false
            }
            saveResidentState(for: id)
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, selection == id, generation == timelineGeneration else { return }
            reportConversationReadFailure(error, operation: operation)
        }
    }

    func inspectorStore(for sessionID: String) -> PadInspectorStore {
        if let existing = inspectorStores[sessionID] {
            return existing
        }
        let created = PadInspectorStore()
        inspectorStores[sessionID] = created
        return created
    }

    func clearSelectionState() {
        resetSessionSync(for: selection)
        if let id = selection {
            timelineRepository.remove(id)
            inspectorStores.removeValue(forKey: id)
        }
        commandConfirmation = nil
        timelineGeneration += 1
        navigationEpoch = UUID()
        navigationMessages = nil; navigationBefore = nil
        messages = []
        refreshDisplayEntries()
        lastTimelineRevision = nil
        before = nil
        capabilities = nil
        selectedSessionUsage = nil
        usageRevision = nil
        composerConfiguration = nil
        commandCatalog = nil
        composerGeneration += 1
        configuringComposer = false
        permissionWrite = nil
        status = ""
        conversationNotice = ""
        navigationEpoch = UUID()
        navigationMessages = nil; navigationBefore = nil
        historyRestorationAnchor = nil
        isLoadingEarlier = false
        isLoadingDetail = false
    }

    func presentationReadKey(_ connection: PadConnection) -> String {
        let switches = "\(capabilities?.switchModel?.available == true)|\(capabilities?.switchReasoning?.available == true)"
        let tier = "\(capabilities?.currentServiceTier ?? "")|\(capabilities?.switchServiceTier?.available == true)|\(capabilities?.switchServiceTier?.reason ?? "")"
        return "\(capabilities?.modelCatalogScope ?? "")|\(switches)|\(selection ?? "")|\(presentationScope(connection))|\(timelineGeneration)|\(capabilities?.readMessages == true)|\(capabilities?.composer == true)|\(capabilities?.currentModel ?? "")|\(capabilities?.currentReasoningLevel ?? "")|\(tier)"
    }

    /// View-owned, cancellable presentation reads. No inventory traversal or
    /// send readiness work is scheduled here; each endpoint can finish independently.
    func loadPresentation(_ connection: PadConnection) async {
        guard selection != nil, connection.canWriteWorkspace else { return }
        async let catalog: Void = loadMissingCommandCatalog(connection)
        async let composer: Void = loadComposerPresentation(connection)
        _ = await (catalog, composer)
    }

    // A streaming turn can change the text many times. Refresh usage at its
    // boundaries without cancelling the independent model and command reads.
    func usageReadKey(_ connection: PadConnection) -> String {
        let window = syncActiveTurnID.map { "turn:\($0)" } ?? "page:\(messageRevision)"
        let route = selection.flatMap { detailSession($0)?.logicalSessionId } ?? capabilities?.sessionId ?? ""
        return "\(selection ?? "")|\(route)|\(presentationScope(connection))|\(timelineGeneration)|\(window)"
    }

    func loadPresentationUsage(_ connection: PadConnection) async {
        guard let id = selection, connection.canWriteWorkspace, usageRevision != messageRevision else { return }
        let scope = presentationScope(connection)
        let generation = timelineGeneration
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard !Task.isCancelled, selection == id, generation == timelineGeneration,
                  presentationScope(connection) == scope else { return }
            let routedID = detailSession(id)?.logicalSessionId ?? capabilities?.sessionId ?? id
            await loadUsage(api, sessionID: id, routedID: routedID, generation: generation, connection: connection)
        } catch { }
    }

    private func loadMissingCommandCatalog(_ connection: PadConnection) async {
        guard commandCatalog == nil, capabilities?.readMessages == true else { return }
        await loadCommandCatalog(connection)
    }

    private func loadComposerPresentation(_ connection: PadConnection) async {
        guard capabilities?.composer == true,
              composerConfiguration == nil
                || capabilities?.modelCatalogScope != composerConfiguration?.modelCatalogScope
                || capabilities?.switchModel.map({ $0.available != composerConfiguration?.switchModel.available }) == true
                || capabilities?.switchReasoning.map({ $0.available != composerConfiguration?.switchReasoning.available }) == true
                || capabilities?.switchServiceTier?.available != composerConfiguration?.switchServiceTier?.available
                || capabilities?.switchServiceTier?.reason != composerConfiguration?.switchServiceTier?.reason
                || capabilities?.currentServiceTier != composerConfiguration?.currentServiceTier
                || capabilities?.currentModel != composerConfiguration?.currentModel
                || capabilities?.currentReasoningLevel != composerConfiguration?.currentReasoningLevel else { return }
        await configureComposer(connection, useSharedCatalog: true)
    }

    func sendControlEnabled(_ connection: PadConnection, sessionID: String) -> Bool {
        selection == sessionID && connection.canWriteWorkspace
            && connection.recoveryBlockedMessage == nil && !connection.busy
            && pending == nil && !outboxSaving && !savingPermissions && capabilities?.send.available == true
            && importingImagesForSession != sessionID
    }

    /// Compatibility repair for hosts whose resident snapshots omit usage.
    /// Never refresh an already populated value or start a polling loop.
    func repairMissingUsage(_ connection: PadConnection) async {
        guard selectedSessionUsage == nil, let id = selection else { return }
        let generation = timelineGeneration
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard selection == id, !Task.isCancelled else { return }
            await loadUsage(api, sessionID: id, routedID: detailSession(id)?.logicalSessionId ?? capabilities?.sessionId ?? id, generation: generation)
            if selection == id { saveResidentState(for: id) }
        } catch { }
    }

    /// One usage read per applied timeline window (desktop refreshes after each
    /// live usage burst). Hosts without a usage reader answer 409; that clears it.
    func loadUsage(_ api: ClientSessionAPI, sessionID: String, routedID: String, generation: Int, connection: PadConnection? = nil) async {
        let scope = connection.map { presentationScope($0) }
        guard usageRevision != messageRevision else { return }
        let revision = messageRevision
        do {
            let snapshot = try await api.usage(sessionId: routedID)
            guard !Task.isCancelled, selection == sessionID, generation == timelineGeneration,
                  connection.map({ presentationScope($0) }) == scope else { return }
            usageRevision = revision
            applyUsage(snapshot, authoritative: true)
        } catch is CancellationError {
            return
        } catch let failure as ClientServiceFailure where failure.code == "CAPABILITY_UNSUPPORTED" {
            guard selection == sessionID, generation == timelineGeneration,
                  connection.map({ presentationScope($0) }) == scope else { return }
            usageRevision = revision
            selectedSessionUsage = nil
        } catch {
            guard selection == sessionID, generation == timelineGeneration else { return }
            // Keep the last valid value on transient failures; a later push repairs it.
        }
    }

    /// Match desktop's tap-to-verify quota read without introducing periodic polling.
    func refreshFreshAccountUsage(_ connection: PadConnection, sessionID: String) async -> ClientSessionUsage? {
        guard selection == sessionID else { return nil }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let snapshot = try await api.usage(sessionId: capabilities?.sessionId ?? sessionID, freshAccount: true)
            guard !Task.isCancelled, selection == sessionID, snapshot.accountFresh == true else { return nil }
            applyUsage(snapshot, authoritative: true)
            return snapshot
        } catch {
            return nil
        }
    }

    func refreshPreparedCapabilities(_ connection: PadConnection, sessionID: String) async -> String? {
        guard selection == sessionID else { return nil }
        let generation = timelineGeneration
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let snapshot = try await api.capabilities(sessionId: sessionID)
            guard !Task.isCancelled, selection == sessionID, timelineGeneration == generation else { return nil }
            capabilities = snapshot
            return nil
        } catch { return error.localizedDescription }
    }

    func loadCommandCatalog(_ connection: PadConnection) async {
        guard let id = selection else { return }
        let routedID = detailSession(id)?.logicalSessionId ?? capabilities?.sessionId ?? id
        let scope = presentationScope(connection)
        let generation = timelineGeneration
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let catalog = try await api.commandCatalog(sessionId: routedID)
            guard presentationScope(connection) == scope, selection == id, generation == timelineGeneration, !Task.isCancelled else { return }
            commandCatalog = catalog
        } catch {
            // Non-blocking: catalog is an enhancement for discovery and suggestions
        }
    }

    /// A replacement view task must wait for a cancelled reader to release its
    /// lease instead of silently dropping the replacement read. Cancelled waiters
    /// are removed promptly, so message bursts cannot accumulate suspended tasks.
    private func waitForComposerReader() async {
        let token = UUID()
        await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                if Task.isCancelled { continuation.resume() }
                else { composerWaiters[token] = continuation }
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                self?.composerWaiters.removeValue(forKey: token)?.resume()
            }
        }
    }

    @discardableResult
    func configureComposer(_ connection: PadConnection, update: [String: String]? = nil, useSharedCatalog: Bool = false) async -> Bool {
        guard let id = selection, capabilities?.composer == true else { return false }
        let scope = presentationScope(connection)
        // Keep explicit mutation submissions single-flight. Only presentation
        // reads wait; they never retry a POST or acquire the global connection busy.
        if update != nil, configuringComposer || savingPermissions { return false }
        while configuringComposer {
            await waitForComposerReader()
            guard !Task.isCancelled, selection == id, presentationScope(connection) == scope else { return false }
        }
        guard !Task.isCancelled, selection == id, presentationScope(connection) == scope else { return false }
        let routedID = detailSession(id)?.logicalSessionId ?? capabilities?.sessionId ?? id
        composerGeneration += 1
        let generation = composerGeneration
        configuringComposer = true
        defer {
            if generation == composerGeneration { configuringComposer = false }
            let waiters = composerWaiters.values
            composerWaiters = [:]
            for waiter in waiters { waiter.resume() }
        }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let result: ClientComposerConfiguration
            if useSharedCatalog, update == nil, let capabilities, capabilities.sessionId == routedID {
                result = try await api.presentationComposer(capabilities)
            } else {
                result = try await api.composer(sessionId: routedID, update: update)
            }
            guard presentationScope(connection) == scope, selection == id, generation == composerGeneration, !Task.isCancelled else { return false }
            if let update {
                guard capabilities?.sessionId == result.sessionId,
                      update["serviceTier"].map({ $0 == result.currentServiceTier && capabilities?.modelCatalogScope == result.modelCatalogScope }) ?? true,
                      update["reasoningLevel"].map({ $0 == result.currentReasoningLevel }) ?? true,
                      update["model"].map({ $0 == result.currentModel }) ?? true else {
                    throw ClientConnectionError.invalidResponse
                }
                capabilities?.acceptComposerSelection(result)
            }
            composerConfiguration = result
            clearConversationReadNotice(update == nil ? .composer : .updateComposer)
            return true
        } catch {
            guard presentationScope(connection) == scope, selection == id, generation == composerGeneration, !Task.isCancelled else { return false }
            reportConversationReadFailure(error, operation: update == nil ? .composer : .updateComposer)
            return false
        }
    }

    // Inventory deltas are already ordered and replayed after reconnect. A permission
    // edit only invalidates the selected Session, never the model catalog or timeline.
    private func refreshPermissionsIfChanged(from previous: ClientSession?) {
        guard let previous, let selection, let row = detailSession(selection), row.id == previous.id,
              row.routingVersion != previous.routingVersion || row.sandbox != previous.sandbox
                || row.approvalPolicy != previous.approvalPolicy,
              row.routingVersion != capabilities?.routingVersion || row.sandbox != capabilities?.sandbox
                || row.approvalPolicy != capabilities?.approvalPolicy else { return }
        capabilityRefreshRevision &+= 1
    }

    func permissionTarget(for id: String) -> PadCommandBinding? {
        guard selection == id, let binding = commandBinding(for: id) else { return nil }
        if binding.routingVersion != nil { return binding }
        guard let info = capabilities, info.sessionId == binding.sessionID,
              info.logicalSessionId == binding.logicalID, let version = info.routingVersion else { return nil }
        return PadCommandBinding(logicalID: binding.logicalID, sessionID: binding.sessionID,
                                 routingVersion: version, bindingID: binding.bindingID)
    }

    func changePermissions(_ choice: ComposerPermissionChoice, sessionID: String, connection: PadConnection) async {
        guard connection.canWriteWorkspace, !savingPermissions,
              let target = permissionTarget(for: sessionID), let version = target.routingVersion else { return }
        let scope = presentationScope(connection)
        let token = UUID()
        func stillSelected() -> Bool {
            selection == sessionID && permissionWrite == token && presentationScope(connection) == scope
        }
        permissionWrite = token
        defer { if permissionWrite == token { permissionWrite = nil } }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard stillSelected(), !Task.isCancelled else { return }
            try await api.setSessionPermissions(choice, owner: target.logicalID, sessionID: target.sessionID, version: version)
            guard stillSelected(), permissionTarget(for: sessionID) == target else { return }
            capabilities?.acceptPermissions(choice)
            saveResidentState(for: sessionID)
            if capabilityRequestToken != nil { capabilityRefreshRevision &+= 1 }
        } catch {
            guard stillSelected() else { return }
            // Never replay a write after a lost reply. The selected capability
            // task reconciles both a rejected edit and a committed one.
            capabilityRefreshRevision &+= 1
            let code = (error as? ClientServiceFailure)?.code
            switch code {
            case "CAPABILITY_UNSUPPORTED", "PROVIDER_CAPABILITY_UNAVAILABLE":
                reportNoticeError(PadL10n("当前模型服务不支持更改权限"))
            case "SESSION_BINDING_CHANGED", "STALE_SESSION_ROUTE":
                reportNoticeError(PadL10n("会话已切换，请核对当前权限。"))
            default:
                reportNoticeError(PadL10n("未能确认权限更改，请核对当前权限。"))
            }
        }
    }

    private func commandBinding(for id: String) -> PadCommandBinding? {
        guard let session = detailSession(id), !session.archived,
              let logicalID = try? ClientSessionOwnershipContract.requireLogicalID(session.logicalSessionId),
              logicalSessionAliases[logicalID] == session.id else { return nil }
        if let resolved = capabilities?.sessionId, resolved != session.id && resolved != logicalID { return nil }
        return PadCommandBinding(logicalID: logicalID, sessionID: session.id,
                                 routingVersion: session.routingVersion, bindingID: session.bindingId)
    }

    func command(_ connection: PadConnection, schedule: ClientMessageSchedule? = nil,
                 confirmation: CommandConfirmation? = nil, suggestedReply: String? = nil, expectedSessionID: String? = nil) async {
        guard connection.canWriteWorkspace, !savingPermissions, expectedSessionID == nil || selection == expectedSessionID else { return }
        if let confirmation, !confirmationMatches(confirmation, connection: connection) {
            commandConfirmation = nil
            status = "命令、草稿或连接已变化，请重新发送并确认。"
            return
        }
        guard let id = selection, pending == nil, importingImagesForSession != id else { return }
        guard let binding = commandBinding(for: id) else {
            status = "会话归属数据需要更新，消息仍保留在草稿中。"
            return
        }
        let routedID = binding.logicalID
        let text = suggestedReply ?? (drafts[id] ?? "")
        let images = suggestedReply == nil ? (draftImages[id] ?? []) : []
        let voice = suggestedReply == nil ? voiceDraft(connection, sessionID: id) : nil
        let hasVoice = voice?.isEmpty == false
        if voice?.busy == true { return }
        if !images.isEmpty || hasVoice {
            let policy = PadAttachmentPolicy(session: capabilities)
            guard images.isEmpty || policy.images else {
                conversationNotice = "当前会话不支持发送图片，附件仍保留在草稿中。"
                return
            }
            guard policy.accepts(images, voices: voice?.entries.count ?? 0, voiceBytes: voice?.byteCount ?? 0) else {
                conversationNotice = policy.limitMessage
                return
            }
        }
        if hasVoice {
            guard schedule == nil, capabilities?.sendAudio == true else {
                conversationNotice = "当前操作不支持语音，附件仍保留在草稿中。"
                return
            }
            guard voice?.canSubmit(text: text, imageCount: images.count,
                imageBytes: images.reduce(0) { $0 + $1.data.count },
                currentModel: composerConfiguration?.currentModel ?? capabilities?.currentModel) == true else { return }
        }
        let mentions = suggestedReply == nil
            ? (draftMentions[id] ?? []).filter { text.contains("@\($0.displayName)") } : []
        let slashCommand = suggestedReply != nil ? nil : ClientConversationCommand.parse(text)
        if slashCommand != nil, !images.isEmpty || !mentions.isEmpty || schedule != nil {
            status = "请单独发送斜杠命令，不要附带图片、引用或定时设置。"
            return
        }
        guard (!text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty || hasVoice) && text.utf16.count <= 16000 else { return }
        if slashCommand == nil, schedule == nil {
            guard sendControlEnabled(connection, sessionID: id) else { return }
            guard capabilities?.reliableMessages?.version == 1,
                  capabilities?.reliableMessages?.messageIdentityVersion == 2 else {
                status = "后端尚未提供身份一致的可靠发送，请更新 Mac 正式版并重新连接。消息仍保留在草稿中。"
                return
            }
            let resumeGeneration = messageQueue.sessionID == id && capabilities?.messageQueue != false
                && !stopSubmissionInFlight ? messageQueue.pausedGeneration : nil
            await enqueueReliableMessage(connection, sessionID: routedID, displaySessionID: id,
                text: text, images: images, mentions: mentions, clearsDraft: suggestedReply == nil,
                voiceDraft: voice, resumeQueueGeneration: resumeGeneration)
            return
        }
        let snapshot = submissionSnapshot(sessionID: id)
        let serverID = connection.serverID, address = connection.address, deviceID = connection.deviceID
        await connection.perform {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard connection.serverID == serverID, connection.address == address, connection.deviceID == deviceID,
                  !Task.isCancelled else { return }
            if let confirmation, !confirmationMatches(confirmation, connection: connection) {
                commandConfirmation = nil
                status = "命令、草稿或连接已变化，请重新发送并确认。"
                return
            }
            guard selection == id, commandBinding(for: id) == binding else {
                status = "会话绑定已变化，消息仍保留在草稿中。"
                return
            }
            commandConfirmation = nil
            let command = PendingCommand(requestID: UUID().uuidString, sessionID: routedID,
                kind: slashCommand == nil ? "send" : "conversation_command", serverID: connection.serverID,
                address: connection.address, draftSessionID: id, receiptSessionID: binding.sessionID)
            // Persist the identity before any mutation. Never persist message text in preferences.
            defaults.set(try JSONEncoder().encode(command), forKey: "pendingCommand")
            pending = command
            // Suggested replies are independent of the user's current draft.
            // They still use the same idempotent send/receipt path, but a later
            // acknowledgement must never clear text or images being composed.
            if suggestedReply == nil { submissions[command.requestID] = snapshot }
            status = ""
            let receipt: ClientCommandReceipt
            do {
                if let slashCommand {
                    receipt = try await api.conversationCommand(sessionId: routedID, requestId: command.requestID,
                        command: slashCommand, confirmed: confirmation != nil)
                } else {
                    receipt = try await api.send(sessionId: routedID, requestId: command.requestID, text: text, images: images, mentions: mentions, schedule: schedule)
                }
            } catch {
                if let failure = error as? ClientServiceFailure, failure.code == "COMMAND_CONFIRMATION_REQUIRED",
                   let slashCommand, pending?.requestID == command.requestID {
                    forgetPending()
                    // The server rejected before dispatch. Confirmation is an
                    // explicit NEW intent, never a replay of an uncertain send.
                    let proposal = CommandConfirmation(command: slashCommand, text: text,
                        binding: binding, draftSessionID: id, draftRevision: snapshot.textRevision,
                        serverID: serverID, address: address, deviceID: deviceID)
                    commandConfirmation = proposal
                    if !confirmationMatches(proposal, connection: connection) {
                        commandConfirmation = nil
                        status = "命令、草稿或连接已变化，请重新发送并确认。"
                    }
                    return
                }
                rejectBeforeDispatch(error, requestID: command.requestID)
                throw error
            }
            // A concurrent receipt read may have already settled this request
            // while the original POST response was still in transit.
            if pending?.requestID == command.requestID { settle(receipt) }
            if schedule != nil, receipt.status == "accepted" { status = "定时消息已创建，可在自动化页面查看。" }
        }
    }

    func sendSuggestedReply(_ connection: PadConnection, sessionID: String, text: String) async {
        guard selection == sessionID else { return }
        await command(connection, suggestedReply: text)
    }

    private func confirmationMatches(_ proposal: CommandConfirmation, connection: PadConnection) -> Bool {
        commandConfirmation?.id == proposal.id
            && selection == proposal.draftSessionID
            && commandBinding(for: proposal.draftSessionID) == proposal.binding
            && connection.serverID == proposal.serverID && connection.address == proposal.address
            && connection.deviceID == proposal.deviceID
            && draftRevisions[proposal.draftSessionID, default: 0] == proposal.draftRevision
            && drafts[proposal.draftSessionID] == proposal.text
            && (draftImages[proposal.draftSessionID] ?? []).isEmpty
            && (draftMentions[proposal.draftSessionID] ?? []).isEmpty
    }

    func reconcile(_ connection: PadConnection) async {
        guard let key = reconciliationKey(connection) else { return }
        _ = await queryReceipt(connection, key: key)
    }

    func reconciliationKey(_ connection: PadConnection) -> ReceiptReconciliationKey? {
        guard connection.connected, let pending,
              pending.serverID == connection.serverID, pending.address == connection.address else { return nil }
        return ReceiptReconciliationKey(requestID: pending.requestID, serverID: pending.serverID,
            address: pending.address, deviceID: connection.deviceID)
    }

    /// Foreground-owned, finite backoff. Queries only: never replays the POST.
    func reconcileAutomatically(_ connection: PadConnection,
                                delays: [Duration] = [.seconds(3)]) async {
        guard let key = reconciliationKey(connection) else { return }
        let run = UUID()
        reconciliationRun = run
        automaticReconciliationActive = true
        defer {
            if reconciliationRun == run {
                reconciliationRun = nil
                automaticReconciliationActive = false
            }
        }
        for delay in delays {
            do { try await Task.sleep(for: delay) } catch { return }
            guard !Task.isCancelled, reconciliationRun == run, reconciliationKey(connection) == key else { return }
            guard await queryReceipt(connection, key: key) else { return }
        }
        guard !Task.isCancelled, reconciliationRun == run, reconciliationKey(connection) == key else { return }
        status = "暂时无法确认请求结果。已停止自动核对，可稍后查询回执；不会自动重发。"
    }

    /// Returns whether another query may help. Reads do not take the global UI lock.
    private func queryReceipt(_ connection: PadConnection, key: ReceiptReconciliationKey) async -> Bool {
        guard !Task.isCancelled, reconciliationKey(connection) == key else { return false }
        guard !receiptReadInFlight else { return true }
        receiptReadInFlight = true
        defer { receiptReadInFlight = false }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let receipt = try await api.receipt(requestId: key.requestID)
            guard !Task.isCancelled, reconciliationKey(connection) == key else { return false }
            settle(receipt)
            if pending == nil { return false }
        } catch is CancellationError {
            return false
        } catch {
            guard !Task.isCancelled, reconciliationKey(connection) == key else { return false }
            // Denial is not proof of non-delivery. Preserve identity and stop
            // automatic reads until access is restored by the user.
            var denied = (error as? ClientServiceFailure).map { [401, 403].contains($0.statusCode) } == true
            if let failure = error as? ClientConnectionError,
               case .httpStatus(let statusCode) = failure {
                denied = [401, 403].contains(statusCode)
            }
            if denied {
                status = "核对发送结果失败：\(PadConnection.explain(error)) 原请求保留，不会自动重发。"
                return false
            }
            if !automaticReconciliationActive {
                status = "暂时无法核对发送结果，请稍后查询回执。原请求保留，不会自动重发。"
            }
        }
        return true
    }

    func settle(_ receipt: ClientCommandReceipt) {
        guard let pending, receipt.requestId == pending.requestID,
              receipt.sessionId == pending.sessionID || receipt.sessionId == pending.receiptSessionID,
              receipt.kind == pending.kind else {
            status = "回执与本机请求不一致，保留待核对记录。"
            return
        }
        if receipt.kind == "conversation_command", receipt.status == "completed" {
            let draftSessionID = pending.draftSessionID ?? receipt.sessionId
            clearSubmittedDraft(requestID: receipt.requestId)
            if receipt.commandResult?.conversationCleared == true {
                for item in outgoingMessages.removeValue(forKey: draftSessionID) ?? [] {
                    outgoingStates.removeValue(forKey: item.id)
                }
                if selection == draftSessionID {
                    clearSelectionState()
                    messageRevision += 1
                }
            }
            // Receipt and realtime event are two deliveries of the SAME row.
            // Do not fabricate a user message or a model Processing state.
            if let result = receipt.commandResult, let messageID = result.messageId {
                let item = ClientMessage(commandMessageID: messageID, result: result)
                outgoingMessages[draftSessionID] = Self.merge(outgoingMessages[draftSessionID] ?? [], [item])
                if selection == draftSessionID { scrollRequest += 1 }
            }
            status = ""
            forgetPending()
        } else if receipt.status == "accepted" || receipt.status == "stop_requested" {
            if receipt.kind == "send" {
                let draftSessionID = pending.draftSessionID ?? receipt.sessionId
                clearSubmittedDraft(requestID: receipt.requestId)
                if selection == draftSessionID { scrollRequest += 1 }
            }
            status = ""
            // Acceptance confirms receipt only, not model execution.
            if let localID = outgoingRequestIDs.removeValue(forKey: receipt.requestId) {
                if let messageID = receipt.messageId {
                    acknowledgeOutgoing(localID: localID, messageID: messageID,
                        sessionID: pending.draftSessionID ?? receipt.sessionId)
                } else if outgoingStates[localID] != nil {
                    outgoingStates[localID] = "Sent"
                }
            }
            forgetPending()
        } else if ["rejected", "failed", "cancelled"].contains(receipt.status) {
            finishRejectedRequest(requestID: receipt.requestId,
                message: receipt.status == "cancelled" ? "请求已取消" : "操作失败（\(receipt.errorCode ?? receipt.status)）")
        } else if receipt.status == "dispatching" {
            // Server acknowledgement of dispatch is not model execution.
            if let messageID = outgoingRequestIDs[receipt.requestId], outgoingStates[messageID] != nil {
                outgoingStates[messageID] = "Sending"
            }
            status = ""
        } else {
            if let messageID = outgoingRequestIDs[receipt.requestId], outgoingStates[messageID] != nil {
                outgoingStates[messageID] = "送达状态未确认"
            }
            status = automaticReconciliationActive ? "" : "暂时无法确认请求是否已送达，请查询回执。不会自动重发。"
        }
    }

    func captureSubmission(requestID: String, sessionID: String) {
        submissions[requestID] = submissionSnapshot(sessionID: sessionID)
    }

    private func submissionSnapshot(sessionID: String) -> SubmissionSnapshot {
        SubmissionSnapshot(sessionID: sessionID,
            textRevision: draftRevisions[sessionID, default: 0],
            imageIDs: (draftImages[sessionID] ?? []).map(\.id),
            mentions: (draftMentions[sessionID] ?? []).map { "\($0.id):\($0.displayName)" })
    }

    private func clearSubmittedDraft(requestID: String) {
        // No snapshot survives process restart: never erase a newly entered draft
        // on the basis of an old persisted request identity alone.
        guard let snapshot = submissions[requestID],
              draftRevisions[snapshot.sessionID, default: 0] == snapshot.textRevision,
              (draftImages[snapshot.sessionID] ?? []).map(\.id) == snapshot.imageIDs,
              (draftMentions[snapshot.sessionID] ?? []).map({ "\($0.id):\($0.displayName)" }) == snapshot.mentions else { return }
        drafts[snapshot.sessionID] = ""
        draftImages[snapshot.sessionID] = []
        draftMentions[snapshot.sessionID] = []
    }

    @discardableResult
    func rejectBeforeDispatch(_ error: Error, requestID: String) -> Bool {
        // These device-gateway codes are emitted before dispatch/journalling.
        // HTTP status alone is NOT proof; conflicts and uncertain failures keep
        // their original request identity for reconciliation, never replay.
        guard pending?.requestID == requestID, let failure = error as? ClientServiceFailure,
              ["INVALID_MESSAGE", "INVALID_COMMAND", "INVALID_IMAGES", "INVALID_MENTIONS",
               "INVALID_SCHEDULE", "CAPABILITY_UNSUPPORTED",
               "INVALID_COMMAND_ARGUMENTS", "PROVIDER_COMMAND_UNSUPPORTED", "COMMAND_CONFIRMATION_REQUIRED",
               "SESSION_NOT_AVAILABLE", "COMMAND_JOURNAL_FULL", "ROUTE_NOT_AVAILABLE"].contains(failure.code) else { return false }
        finishRejectedRequest(requestID: requestID, message: PadConnection.explain(failure))
        return true
    }

    private func finishRejectedRequest(requestID: String, message: String) {
        guard let pending, pending.requestID == requestID else { return }
        defer { forgetPending() }
        if let id = outgoingRequestIDs.removeValue(forKey: requestID), outgoingStates[id] != nil {
            outgoingStates[id] = "发送失败：\(message)"
            // The local message already owns this diagnostic, including its
            // dismissal identity. Do not add a second, transient status item.
            if timelineErrors.contains(where: { $0.id == id }) {
                status = ""
                return
            }
        }
        if selection == (pending.draftSessionID ?? pending.sessionID) { reportStatusError(message) }
    }

    func forgetPending() {
        if let pending { submissions.removeValue(forKey: pending.requestID) }
        pending = nil
        defaults.removeObject(forKey: "pendingCommand")
    }
}
