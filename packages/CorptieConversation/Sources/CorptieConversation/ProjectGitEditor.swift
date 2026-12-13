import CorptieClientCore
import Foundation
import Observation

/// An editor lives inside one project sheet. No project-list row observes the
/// branch catalog, candidate commits or preview while the sheet is closed.
@MainActor @Observable
final class ProjectGitEditor {
    enum Operation { case change, port }
    let projectID: String
    var draft: ClientProjectMaintenanceDraft {
        didSet { if review != nil { edit() } }
    }
    var operation: Operation = .change { didSet { clearCandidates() } }
    var portMode: ClientProjectPort.Mode = .merge { didSet { clearCandidates() } }
    var target = "" { didSet { clearCandidates() } }
    var source: String { didSet { clearCandidates() } }
    private(set) var conflicts: [ClientProjectPortPreview.Conflict] = []
    private var resolutions: [ClientProjectPort.Resolution] = []
    var choices: [String: ClientProjectPort.Resolution.Side] = [:]
    private(set) var candidates: [ClientProjectPortPreview.Commit]?
    @ObservationIgnored private var candidateIDs: Set<String> = []
    private(set) var selected: [String] = []
    private(set) var review: ClientProjectGitReview?
    private(set) var busy = false
    private(set) var failure: String?
    private(set) var uncertain = false
    private(set) var completed = false

    init(projectID: String, draft: ClientProjectMaintenanceDraft) {
        self.projectID = projectID
        self.source = draft.options.maintenanceBranch ?? ""
        self.draft = draft
        self.draft.local = ""
    }

    var needsCandidates: Bool { operation == .port && portMode == .cherryPick && candidates == nil }
    var canPreview: Bool {
        guard !busy, review == nil, !completed else { return false }
        switch operation {
        case .change: return draft.maintenance != nil
        case .port:
            guard draft.portSources.contains(source), draft.canPort(to: target),
                  conflicts.allSatisfy({ choices[$0.key] != nil }) else { return false }
            return portMode == .merge || needsCandidates || !selected.isEmpty
        }
    }

    func toggle(_ oid: String) {
        guard !busy, review == nil, candidateIDs.contains(oid) else { return }
        cancelResolutions()
        if let index = selected.firstIndex(of: oid) {
            selected.remove(at: index)
        } else {
            selected.append(oid)
        }
    }

    func cancelResolutions() {
        guard !uncertain && !busy && !completed else { return }
        conflicts = []
        resolutions = []
        choices = [:]
        failure = nil
    }

    private func clearCandidates() {
        guard !uncertain, !completed else { return }
        review = nil
        cancelResolutions()
        candidates = nil
        candidateIDs = []
        selected = []
        failure = nil
    }

    func edit() {
        guard !busy, !uncertain, !completed else { return }
        cancelResolutions()
        review = nil
    }

    func preview(api: @MainActor () async throws -> ClientProjectGitAPI) async {
        guard canPreview else { return }
        busy = true
        failure = nil
        defer { busy = false }
        do {
            let client = try await api()
            let result: ClientProjectGitReview
            switch operation {
            case .change:
                guard let maintenance = draft.maintenance else { return }
                result = try await client.previewSwitch(projectId: projectID, maintenance: maintenance)
                guard operation == .change, maintenance == draft.maintenance else { return }
                if case let .change(_, change) = result.preview, let current = draft.options.maintenanceBranch,
                   current != change.from {
                    throw ClientServiceFailure(statusCode: 409, code: "PROJECT_MAINTENANCE_CHANGED")
                }
            case .port:
                let decisions = conflicts.compactMap { item -> ClientProjectPort.Resolution? in
                    guard let side = choices[item.key] else { return nil }
                    return .init(key: item.key, side: side)
                }
                let commits = portMode == .cherryPick && !needsCandidates ? selected : nil
                let input = ClientProjectPort(projectId: projectID, targetBranch: target,
                    sourceBranch: source, mode: portMode, commits: commits, resolutions: resolutions + decisions)
                result = try await client.previewPort(input)
                guard operation == .port, source == input.sourceBranch, target == input.targetBranch, portMode == input.mode,
                      commits == nil || commits == selected else { return }
                if case let .port(_, page) = result.preview, let unresolved = page.conflicts, !unresolved.isEmpty {
                    resolutions = input.resolutions
                    choices = [:]
                    conflicts = unresolved
                    return
                }
                if needsCandidates, case let .port(_, page) = result.preview {
                    candidates = page.commits
                    candidateIDs = Set(page.commits.map(\.oid))
                    return
                }
            }
            review = result
        } catch {
            failure = error.localizedDescription
        }
    }

    func execute(api: @MainActor () async throws -> ClientProjectGitAPI,
                 completion: (OperationNotificationOutcome, String?) -> Void) async {
        guard !busy, !completed, let review, review.canExecute, failure == nil || uncertain else { return }
        busy = true
        defer { busy = false }
        do {
            try await api().execute(review)
            completed = true
            uncertain = false
            failure = nil
            switch review.preview {
            case .change(_, let change): completion(.succeeded, change.to)
            case .port: completion(.succeeded, nil)
            }
        } catch {
            // Only an explicit rejection allows replacing the request. A lost
            // response keeps the same review for a user-initiated retry.
            if let service = error as? ClientServiceFailure, (400..<500).contains(service.statusCode),
               !["PORT_RECEIPT_PENDING", "PORT_UPDATE_FAILED", "PROJECT_RECOVERY_PENDING"].contains(service.code) {
                uncertain = false
            } else {
                uncertain = true
            }
            failure = error.localizedDescription
            completion(uncertain ? .unconfirmed : .failed, nil)
        }
    }
}
