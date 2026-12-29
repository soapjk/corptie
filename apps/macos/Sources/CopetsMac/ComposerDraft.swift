import AppKit
import Foundation
import CorptieConversation
import CorptieClientCore
import Observation

typealias ComposerMentionQuery = CorptieConversation.ComposerMentionQuery

@MainActor
final class ComposerDraftRepository {
    private static var pendingFocusSessionID: String?
    private static var focusDeadline = Date.distantPast

    static func requestUserFocus(for sessionID: String) {
        pendingFocusSessionID = sessionID
        focusDeadline = Date().addingTimeInterval(5)
        NotificationCenter.default.post(name: .consoleComposerFocusRequested, object: sessionID)
    }

    static func hasPendingFocus(for sessionID: String?) -> Bool {
        sessionID != nil && pendingFocusSessionID == sessionID && Date() < focusDeadline
    }

    static func consumeFocus(for sessionID: String?) {
        if pendingFocusSessionID == sessionID { pendingFocusSessionID = nil }
    }
    static let shared = ComposerDraftRepository()
    private let drafts = NSMapTable<NSString, ComposerDraftBuffer>.strongToWeakObjects()
    private var focusedDraft: ComposerDraftBuffer?
    private let imageStore: ComposerDraftImageStore
    private var writers: [String: Task<Void, Never>] = [:]
    private var deadlines: [String: ContinuousClock.Instant] = [:]
    // A failed save must remain available even if its editor closes.
    private var unsaved: [String: ComposerDraftBuffer] = [:]

    init(imageStore: ComposerDraftImageStore = .shared) { self.imageStore = imageStore }

    var hasPendingWrites: Bool { !unsaved.isEmpty }

    func protectedWorkerSessionIDs(_ items: [TaskSessionCleanupItem]) async throws -> Set<String> {
        var protected = Set<String>()
        for item in items where item.state == .eligible {
            try Task.checkCancellation()
            guard let id = item.sessionId else { protected.insert(item.id); continue }
            do {
                if try await imageStore.load(sessionID: id)?.hasUnsentContent == true {
                    protected.insert(item.id)
                }
            } catch { protected.insert(item.id) }
        }
        // Check live buffers after the asynchronous reads, including writes
        // made in a detached window during the undo period.
        for item in items {
            guard let id = item.sessionId, let draft = unsaved[id] ?? drafts.object(forKey: id as NSString) else { continue }
            if !draft.text.isEmpty || draft.hasAttachments || draft.snapshot.mentions?.isEmpty == false {
                protected.insert(item.id)
            }
        }
        return protected
    }

    private func scheduleSave(_ draft: ComposerDraftBuffer, sessionID: String) {
        unsaved[sessionID] = draft
        let cleared = draft.text.isEmpty && !draft.hasAttachments
        deadlines[sessionID] = cleared ? .now : .now.advanced(by: .milliseconds(300))
        if let writer = writers[sessionID] {
            if cleared { writer.cancel() }
            return
        }
        writers[sessionID] = Task {
            defer { writers[sessionID] = nil }
            while let deadline = deadlines[sessionID], let latest = unsaved[sessionID] {
                if !Task.isCancelled && ContinuousClock.now < deadline {
                    try? await Task.sleep(until: deadline, clock: .continuous)
                    continue
                }
                deadlines[sessionID] = nil
                do {
                    try await imageStore.save(latest.snapshot, sessionID: sessionID)
                    if deadlines[sessionID] == nil { unsaved[sessionID] = nil }
                } catch { ClientFailureDiagnostics.log(error, operation: "ComposerDraft.persist") }
            }
        }
    }

    func removeDeletedSession(_ sessionID: String, preserveDraft: Bool = false) async throws {
        let draft = drafts.object(forKey: sessionID as NSString)
        draft?.onChange = nil
        if focusedDraft === draft { focusedDraft = nil }
        drafts.removeObject(forKey: sessionID as NSString)
        Self.consumeFocus(for: sessionID)
        // For host cleanup, let the regular writer finish the last edit and
        // leave the local draft and attachment copies intact.
        if preserveDraft {
            if let pending = unsaved[sessionID], writers[sessionID] == nil { scheduleSave(pending, sessionID: sessionID) }
        } else {
            deadlines[sessionID] = nil
            unsaved[sessionID] = nil
        }
        if let writer = writers[sessionID] {
            writer.cancel()
            await writer.value
        }
        if preserveDraft && unsaved[sessionID] != nil { return }
        try await imageStore.removeDraft(sessionID: sessionID, currentImages: draft?.images ?? [], currentFiles: draft?.files ?? [],
                                         preserveUnsent: preserveDraft)
    }

    func flushPendingWrites() async {
        // Cancel only the debounce wait. The writer drains edits received during I/O.
        for (id, draft) in unsaved where writers[id] == nil { scheduleSave(draft, sessionID: id) }
        while !writers.isEmpty {
            let batch = Array(writers.values)
            for writer in batch { writer.cancel() }
            for writer in batch { await writer.value }
        }
    }

    func requestFocus(for sessionId: String) {
        focusedDraft?.focusRequested = false
        let draft = draft(for: sessionId)
        focusedDraft = draft
        draft.focusRequested = true
        draft.focusEventNumber = NSApp.currentEvent?.eventNumber
        NotificationCenter.default.post(name: .consoleComposerFocusRequested, object: sessionId)
    }

    func draft(for sessionId: String) -> ComposerDraftBuffer {
        if let draft = drafts.object(forKey: sessionId as NSString) {
            return draft
        }
        let draft = ComposerDraftBuffer()
        draft.sessionId = sessionId
        drafts.setObject(draft, forKey: sessionId as NSString)
        draft.onChange = { [weak self, weak draft] in
            guard let self, let draft else { return }
            self.scheduleSave(draft, sessionID: sessionId)
        }
        Task {
            do {
                let saved = try await imageStore.load(sessionID: sessionId)
                guard draft.persistenceRevision == 0, let saved else { return }
                draft.restore(saved)
                NotificationCenter.default.post(name: .composerDraftRestored, object: sessionId)
            } catch { ClientFailureDiagnostics.log(error, operation: "ComposerDraft.restore") }
        }
        return draft
    }

    func retainDrafts(for sessionIds: Set<String>) {
        for key in drafts.keyEnumerator().allObjects.compactMap({ $0 as? NSString })
            where !sessionIds.contains(key as String) {
            drafts.removeObject(forKey: key)
        }
    }
}

@MainActor
final class ComposerDraftBuffer {
    var focusRequested = false
    var focusEventNumber: Int?
    var sessionId: String?
    // Share attachment changes across editors without observing every keystroke.
    @Observable fileprivate final class Attachments {
        var images: [ComposerDraftImage] = []
        var files: [ComposerDraftFile] = []
    }
    private let attachments = Attachments()
    var images: [ComposerDraftImage] {
        get { attachments.images }
        set { attachments.images = newValue; changed() }
    }
    var files: [ComposerDraftFile] {
        get { attachments.files }
        set { attachments.files = newValue; changed() }
    }
    var hasAttachments: Bool { !images.isEmpty || !files.isEmpty }
    var attachmentCount: Int { images.count + files.count + voiceDraft.entries.count }
    var attachmentBytes: Int {
        images.reduce(0) { $0 + ($1.local?.byteLength ?? 0) } + files.reduce(0) { $0 + $1.byteLength }
    }
    func removeFile(_ file: ComposerDraftFile) {
        files.removeAll { $0.id == file.id }
        Task { try? await ComposerDraftImageStore.shared.remove(file) }
    }
    let voiceDraft = ComposerVoiceDraft()
    var onChange: (() -> Void)?
    private(set) var persistenceRevision: UInt64 = 0
    private func changed() { persistenceRevision &+= 1; onChange?() }
    var mentions: [ConversationMention] = [] { didSet { if mentions != oldValue { changed() } } }

    fileprivate var snapshot: PersistedComposerDraft {
        PersistedComposerDraft(text: text, images: images, mentions: mentions,
                               restoredWithdrawalIDs: restoredWithdrawalIDs, files: files.isEmpty ? nil : files)
    }

    fileprivate func restore(_ saved: PersistedComposerDraft) {
        let notify = onChange
        onChange = nil
        updateFromEditor(saved.text)
        images = saved.images
        files = saved.files ?? []
        mentions = saved.mentions ?? []
        restoredWithdrawalIDs = saved.restoredWithdrawalIDs ?? []
        onChange = notify
    }
    struct Submission: Equatable {
        let text: String
        let revision: UInt64
    }

    private var restoredWithdrawalIDs: Set<String> = []
    private(set) var text: String
    private(set) var revision: UInt64

    init(text: String = "", revision: UInt64 = 0) {
        self.text = text
        self.revision = revision
    }

    var hasSendableText: Bool {
        text.rangeOfCharacter(from: CharacterSet.whitespacesAndNewlines.inverted) != nil
    }

    @discardableResult
    func updateFromEditor(_ nextText: String) -> Bool {
        guard text != nextText else {
            return false
        }
        text = nextText
        if nextText.isEmpty { restoredWithdrawalIDs.removeAll() }
        revision &+= 1
        changed()
        return true
    }

    @discardableResult
    func restoreWithdrawnMessage(id: String, message: WithdrawnUserMessage) -> Bool {
        if restoredWithdrawalIDs.contains(id) { return true }
        let newImages = message.images.filter { image in !images.contains(where: { $0.server?.managedPath == image.managedPath }) }.map { ComposerDraftImage(server: $0) }
        guard attachmentCount + newImages.count <= ComposerShellMetrics.maximumAttachments else { return false }
        restoredWithdrawalIDs.insert(id)
        let existing = text
        updateFromEditor(existing.isEmpty ? message.text : existing + (message.text.isEmpty ? "" : "\n\n" + message.text))
        images.append(contentsOf: newImages)
        return true
    }

    func submission() -> Submission? {
        guard hasSendableText else {
            return nil
        }
        return Submission(text: text, revision: revision)
    }

    @discardableResult
    func clear(ifUnchangedSince submission: Submission) -> Bool {
        guard revision == submission.revision, text == submission.text else {
            return false
        }
        text = ""
        restoredWithdrawalIDs.removeAll()
        revision &+= 1
        changed()
        return true
    }

    @discardableResult
    func restoreAfterFailedSubmission(_ submission: Submission) -> Bool {
        guard revision == submission.revision &+ 1, text.isEmpty else {
            return false
        }
        text = submission.text
        revision &+= 1
        changed()
        return true
    }
}

@MainActor
final class ComposerEditorController {
    let draft: ComposerDraftBuffer
    let presentation = ComposerEditorPresentation()
    private weak var textView: NSTextView?
    private(set) var isPresentationEnabled = true
    private(set) var presentationGeneration: UInt64 = 0
    private var presentedDraftRevision: UInt64
    var permitsFocus: (() -> Bool)?
    var permitsDraftUpdates: (() -> Bool)?
    var onPresentationResume: (() -> Void)?

    init(draft: ComposerDraftBuffer) {
        self.draft = draft
        presentedDraftRevision = draft.revision
    }

    func attach(_ textView: NSTextView) {
        if self.textView !== textView {
            self.textView = textView
            presentedDraftRevision = draft.revision
        }
        if textView.isEditable != isPresentationEnabled { textView.isEditable = isPresentationEnabled }
        focusIfRequested()
    }

    func suspendPresentation() {
        guard isPresentationEnabled else { return }
        isPresentationEnabled = false; presentationGeneration &+= 1
        draft.focusRequested = false
        ComposerDraftRepository.consumeFocus(for: draft.sessionId)
        if textView?.hasMarkedText() != true { textView?.isEditable = false }
    }
    func resumePresentation() {
        guard !isPresentationEnabled else { return }
        isPresentationEnabled = true; presentationGeneration &+= 1
        if let textView {
            if presentedDraftRevision != draft.revision, !textView.hasMarkedText() {
                if textView.string != draft.text {
                    textView.string = draft.text
                    textView.setSelectedRange(NSRange(location: draft.text.utf16.count, length: 0))
                }
                presentedDraftRevision = draft.revision
            }
            textView.isEditable = true
        }
        onPresentationResume?()
        focusIfRequested()
    }
    /// End composition through AppKit. A refused resignation blocks the
    /// switch; never copy unconfirmed marked text into another Session.
    func finishEditingForSessionSwitch() -> Bool {
        guard let textView else { return true }
        guard let window = textView.window else { return !textView.hasMarkedText() }
        if window.firstResponder !== textView { return !textView.hasMarkedText() }
        guard window.makeFirstResponder(nil) else { return false }
        guard !textView.hasMarkedText() else {
            window.makeFirstResponder(textView)
            return false
        }
        // Another window may have edited this draft while this window was inactive.
        if presentedDraftRevision == draft.revision { recordEditorText(textView.string) }
        return true
    }

    func belongs(to window: NSWindow) -> Bool { textView?.window === window }

    func synchronizeExternalDraft() {
        guard isPresentationEnabled, let textView, !textView.hasMarkedText(), presentedDraftRevision != draft.revision else { return }
        textView.string = draft.text
        textView.setSelectedRange(NSRange(location: draft.text.utf16.count, length: 0))
        presentedDraftRevision = draft.revision
        presentation.resetRevision &+= 1
    }

    func focusIfRequested() {
        guard isPresentationEnabled,
              draft.focusRequested || ComposerDraftRepository.hasPendingFocus(for: draft.sessionId) else { return }
        let generation = presentationGeneration
        DispatchQueue.main.async { [weak self] in
            guard let self,
                  self.isPresentationEnabled, self.presentationGeneration == generation,
                  self.draft.focusRequested || ComposerDraftRepository.hasPendingFocus(for: self.draft.sessionId),
                  let textView = self.textView, !textView.isHiddenOrHasHiddenAncestor,
                  let window = textView.window, window.isKeyWindow else { return }
            let ownsFocus = self.permitsFocus?() ?? (BackendClient.shared.selectedSession?.id == self.draft.sessionId)
            guard ownsFocus,
                  textView.isEditable else {
                self.draft.focusRequested = false
                return
            }
            guard window.makeFirstResponder(textView), window.firstResponder === textView else { return }
            self.draft.focusRequested = false
            ComposerDraftRepository.consumeFocus(for: self.draft.sessionId)
        }
    }

    func recordEditorText(_ text: String) {
        guard permitsDraftUpdates?() ?? true else { return }
        draft.updateFromEditor(text)
        presentedDraftRevision = draft.revision
    }

    @discardableResult
    func replaceMentionQuery(_ query: ComposerMentionQuery, with displayName: String) -> Bool {
        guard isPresentationEnabled, let textView, !textView.hasMarkedText(),
              NSMaxRange(query.replacementRange) <= (textView.string as NSString).length else { return false }
        let replacement = "@\(displayName) "
        textView.insertText(replacement, replacementRange: query.replacementRange)
        recordEditorText(textView.string)
        return true
    }

    func submission(allowingImageOnly: Bool = false) -> ComposerDraftBuffer.Submission? {
        if let textView {
            guard !textView.hasMarkedText() else { return nil }
            guard presentedDraftRevision == draft.revision else {
                synchronizeExternalDraft()
                return nil
            }
            draft.updateFromEditor(textView.string)
            presentedDraftRevision = draft.revision
        }
        if let submission = draft.submission() { return submission }
        guard allowingImageOnly, draft.hasAttachments || !draft.voiceDraft.isEmpty else { return nil }
        return ComposerDraftBuffer.Submission(text: draft.text, revision: draft.revision)
    }

    @discardableResult
    func clear(ifUnchangedSince submission: ComposerDraftBuffer.Submission) -> Bool {
        guard draft.clear(ifUnchangedSince: submission) else {
            return false
        }
        if isPresentationEnabled, let textView, !textView.hasMarkedText() {
            textView.string = ""
            textView.setSelectedRange(NSRange(location: 0, length: 0))
            textView.needsDisplay = true
            presentedDraftRevision = draft.revision
        }
        presentation.resetRevision &+= 1
        return true
    }

    @discardableResult
    func restoreAfterFailedSubmission(_ submission: ComposerDraftBuffer.Submission) -> Bool {
        guard draft.restoreAfterFailedSubmission(submission) else {
            return false
        }
        if isPresentationEnabled, let textView, !textView.hasMarkedText() {
            textView.string = submission.text
            textView.setSelectedRange(NSRange(location: submission.text.utf16.count, length: 0))
            textView.needsDisplay = true
            presentedDraftRevision = draft.revision
        }
        presentation.resetRevision &+= 1
        return true
    }
}

/// The native editor owns programmatic clear/restore notifications. Only its
/// SwiftUI leaf observes them; typing and selection never publish here.
@MainActor @Observable
final class ComposerEditorPresentation {
    fileprivate(set) var resetRevision: UInt64 = 0
}

extension Notification.Name { static let composerDraftRestored = Notification.Name("Corptie.composerDraftRestored") }
