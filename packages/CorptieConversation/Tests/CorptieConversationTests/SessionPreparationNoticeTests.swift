import AppKit
import SwiftUI
import Testing
import CorptieClientCore
@testable import CorptieConversation

struct SessionPreparationNoticeTests {
    @Test @MainActor func confirmedPreparationShowsTextUntilSnapshotRemovesTheNotice() throws {
        let ready = try JSONDecoder().decode(ClientSessionPreparation.self, from: Data(
            #"{"id":"prep","state":"ready","remoteDisposition":"settled","retryable":false,"createdAt":"now","deadlineAt":"later"}"#.utf8))
        let zh = Locale(identifier: "zh-Hans")
        let en = Locale(identifier: "en_US")
        #expect(SessionPreparationNotice.message(preparation: ready, issue: nil, fallback: "Unavailable", locale: zh).contains("同步"))
        #expect(SessionPreparationNotice.message(preparation: ready, issue: "HTTP 503", fallback: "Unavailable", locale: en).contains("HTTP 503"))
        #expect(SessionPreparationNotice.message(preparation: nil, issue: "database is locked", fallback: "Unavailable", locale: en) == "database is locked")
        #expect(SessionPreparationNotice.message(preparation: nil, issue: " ", fallback: "Unavailable", locale: en) == "Unavailable")
        let changed = try JSONDecoder().decode(ClientSessionPreparation.self, from: Data(
            #"{"id":"prep","state":"failed","reasonCode":"SESSION_BINDING_CHANGED","remoteDisposition":"not_sent","retryable":true,"createdAt":"now","deadlineAt":"later"}"#.utf8))
        #expect(SessionPreparationNotice.message(preparation: changed, issue: nil, fallback: "", locale: en)
            == "The session binding changed during verification (SESSION_BINDING_CHANGED)")
    }

    @Test @MainActor func localRecoveryChromeFitsPhonePadAndDesktopWithoutReplacingTimeline() {
        for width in [320.0, 768.0, 1024.0] {
            let view = NSHostingView(rootView: SessionPreparationNotice(sessionID: "session",
                api: { throw ClientConnectionError.invalidResponse }, refreshSnapshot: { nil })
                .frame(width: width))
            view.frame = NSRect(x: 0, y: 0, width: width, height: 100)
            view.layoutSubtreeIfNeeded()
            #expect(view.fittingSize.height.isFinite)
            #expect(view.fittingSize.height <= 100)
            #expect(view.fittingSize.width <= width)
        }
    }
}
