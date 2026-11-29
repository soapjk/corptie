#if os(macOS)
import AppKit
import SwiftUI
import Testing
import CorptieClientCore
@testable import CorptieConversation

@MainActor
struct MessageStatusBadgeLayoutTests {
    @Test func clockAndPlaneFillTheirOwnSilhouettes() throws {
        func bitmap(_ state: UserMessageStatusPresentation?) throws -> NSBitmapImageRep {
            let glyph = UserMessageStatusGlyph(status: try #require(state))
            let renderer = ImageRenderer(content: glyph)
            renderer.scale = 8
            return NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
        }
        let clock = try bitmap(.init(authoritativeStatus: "queued", legacyStatus: nil))
        let plane = try bitmap(.init(authoritativeStatus: nil, legacyStatus: nil, localDeliveryState: "Sending"))
        let middle = clock.pixelsWide / 2
        // The clock encloses its centre and its left rim. The plane tapers
        // towards its tip and must leave the same rim pixel transparent.
        #expect(clock.colorAt(x: middle, y: middle)?.alphaComponent == 1)
        #expect(clock.colorAt(x: 5, y: middle)?.alphaComponent == 1)
        #expect(plane.colorAt(x: 5, y: middle)?.alphaComponent == 0)
        #expect(plane.colorAt(x: middle + 8, y: middle)?.alphaComponent == 1)
        #expect(clock.colorAt(x: 0, y: 0)?.alphaComponent == 0)
    }

    @Test func statusChangesDoNotResizeMessage() {
        let states: [String?] = [nil, "Sending", "Sent", "等待重试，将自动发送",
            "送达状态未确认", "发送失败：测试", "上传图片 50%"]
        let sizes = states.map { state in
            let status = UserMessageStatusPresentation(authoritativeStatus: nil,
                legacyStatus: nil, localDeliveryState: state)
            let host = NSHostingView(rootView: MessageTextCard(messageID: "layout-test",
                role: .user, timestamp: "", showsActions: false, actionsAlwaysVisible: false,
                cardWidth: 160, status: status, copy: {}) {
                    Text("测试消息").frame(height: 20)
                })
            return host.fittingSize
        }
        for size in sizes { #expect(size == sizes[0]) }
        #expect(sizes[0].height == 40)
    }
}
#endif
