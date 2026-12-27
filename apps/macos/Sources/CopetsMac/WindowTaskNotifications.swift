import CorptieClientCore
import CorptieConversation
import Foundation
import Observation

/// Only presentation data lives here. A dismissed progress card still has a live owner.
struct WindowTaskNotice: Identifiable, Equatable {
    enum ID: Hashable {
        case cleanup(String)
        case background(String)
    }

    enum Status: Equatable {
        case running, success, partial, attention, failed

        var duration: Duration {
            switch self {
            case .running, .success: .seconds(3)
            case .partial: .seconds(6)
            case .attention, .failed: .seconds(8)
            }
        }
    }

    struct Progress: Equatable {
        let processed: Int
        let total: Int
    }

    let id: ID
    let status: Status
    let title: String
    var subtitle: String?
    var progress: Progress?
    var details: [String] = []
    var allowsRetry = false

    @MainActor
    init(record: BackgroundTaskRecord) {
        id = .background(record.id)
        title = record.title
        switch record.state {
        case .running: status = .running
        case .succeeded:
            status = .success
            if record.detail != title, !record.detail.isEmpty { subtitle = record.detail }
        case .failed:
            status = .failed
            subtitle = L10n("Operation failed")
            if !record.detail.isEmpty { details = [record.detail] }
            allowsRetry = record.allowsRetry
        }
    }

    @MainActor
    init?(cleanupID: String, phase: TaskSessionCleanup.Notice.Phase, items: [TaskSessionCleanupItem]) {
        guard phase != .reversible, !items.isEmpty else { return nil }
        id = .cleanup(cleanupID)
        if phase != .finished {
            status = .running
            title = phase == .reconciling ? L10n("正在核对清理结果") : L10n("正在清理任务会话")
            if items.count > 1 {
                let count = items.reduce(0) { count, item in
                    switch item.state {
                    case .deleted, .retained, .attention: count + 1
                    case .eligible, .pending: count
                    }
                }
                progress = Progress(processed: count, total: items.count)
            }
            return
        }

        var deleted = 0, retained = 0, attention = 0
        for item in items {
            let reason: String
            switch item.state {
            case .deleted:
                deleted += 1
                guard item.reason == "WORKTREE_RETAINED_FOR_PROCESS" else { continue }
                reason = L10n("工作区仍被占用，已保留工作区和分支。")
            case .retained:
                retained += 1
                reason = taskSessionCleanupReason(item.reason)
            case .attention, .pending, .eligible:
                attention += 1
                reason = taskSessionCleanupReason(item.reason)
            }
            details.append(items.count > 1 ? "\(item.title ?? item.id) · \(reason)" : reason)
        }
        status = attention > 0 ? .attention : (details.isEmpty ? .success : .partial)
        if deleted > 0 {
            title = L10nFormat("已清理 %d 个任务会话", deleted)
        } else {
            title = attention > 0 ? L10n("请核对清理结果") : L10n("已保留任务会话")
        }
        var summary: [String] = []
        if retained > 0 { summary.append(L10nFormat("保留 %d 个", retained)) }
        if attention > 0 { summary.append(L10nFormat("需核对 %d 个", attention)) }
        if details.count > retained + attention { summary.append(L10n("已保留工作区")) }
        if !summary.isEmpty { subtitle = summary.joined(separator: " · ") }
    }
}

/// Window-owned visibility, shared by the header and the single floating stack.
/// The next deadline drives one cancellable sleep, never a repeating progress timer.
@MainActor @Observable
final class WindowTaskNotifications {
    typealias Instant = ContinuousClock.Instant
    typealias ID = WindowTaskNotice.ID

    enum Display: Equatable {
        case waiting(Instant), visible(Instant), paused(Duration), folded

        var isVisible: Bool {
            switch self {
            case .visible, .paused: true
            case .waiting, .folded: false
            }
        }
    }

    struct Entry: Identifiable {
        var notice: WindowTaskNotice
        var display: Display
        var id: ID { notice.id }
    }

    private(set) var entries: [Entry] = []
    static let limit = 3

    var nextDeadline: Instant? {
        let hasRoom = entries.filter { $0.display.isVisible }.count < Self.limit
        return entries.compactMap { entry -> Instant? in
            switch entry.display {
            case .waiting(let deadline): hasRoom ? deadline : nil
            case .visible(let deadline): deadline
            case .folded, .paused: nil
            }
        }.min()
    }

    func synchronize(_ incoming: [WindowTaskNotice], at now: Instant = .now) {
        var previous = Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0) })
        var next = incoming.map { notice -> Entry in
            if var entry = previous.removeValue(forKey: notice.id), entry.notice.status == notice.status {
                entry.notice = notice
                return entry
            }
            return Entry(notice: notice, display: .waiting(
                notice.status == .running ? now.advanced(by: .seconds(1)) : now
            ))
        }
        // The owner can expire a completion while it is queued or the user is reading it.
        next += entries.filter { entry in
            guard previous[entry.id] != nil, entry.display != .folded else { return false }
            return entry.notice.status == .success || entry.notice.status == .partial
        }
        entries = next
        showReady(at: now)
    }

    private func showReady(at now: Instant) {
        var room = Self.limit - entries.filter { $0.display.isVisible }.count
        for index in entries.indices {
            guard room > 0 else { break }
            guard case .waiting(let time) = entries[index].display, time <= now else { continue }
            let duration = entries[index].notice.status.duration
            entries[index].display = .visible(now.advanced(by: duration))
            room -= 1
        }
    }

    func setPaused(_ paused: Bool, id: ID, at now: Instant = .now) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        switch (paused, entries[index].display) {
        case (true, .visible(let deadline)):
            entries[index].display = .paused(max(.zero, now.duration(to: deadline)))
        case (false, .paused(let remaining)):
            entries[index].display = .visible(now.advanced(by: remaining))
        default: break
        }
    }

    func reveal(_ id: ID, at now: Instant = .now) {
        guard let index = entries.firstIndex(where: { $0.id == id }), !entries[index].display.isVisible else { return }
        if entries.filter({ $0.display.isVisible }).count >= Self.limit {
            guard let last = entries.lastIndex(where: {
                if case .visible = $0.display { return true }
                return false
            }) else { return }
            entries[last].display = entries[last].notice.status == .running ? .folded : .waiting(now)
        }
        let duration = entries[index].notice.status.duration
        entries[index].display = .visible(now.advanced(by: duration))
    }

    func close(_ id: ID, dismiss: (ID) -> Void) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        if entries[index].notice.status == .running {
            entries[index].display = .folded
        } else {
            entries.remove(at: index)
            dismiss(id)
        }
    }

    func toggle(_ id: ID) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        if entries[index].display.isVisible {
            entries[index].display = .folded
        } else {
            reveal(id)
        }
    }

    func advance(to now: Instant, dismiss: (ID) -> Void) {
        for index in entries.indices.reversed() {
            guard case .visible(let deadline) = entries[index].display, deadline <= now else { continue }
            switch entries[index].notice.status {
            case .running, .failed:
                // Failures owned by BackgroundTaskCenter still offer details and manual retry.
                entries[index].display = .folded
            case .success, .partial, .attention:
                // Cleanup results already have a receipt in the notification inbox.
                dismiss(entries.remove(at: index).id)
            }
        }
        showReady(at: now)
    }
}
