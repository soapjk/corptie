#if os(macOS)
import AppKit
import SwiftUI
import Testing
import CorptieClientCore
@testable import CorptieConversation

@MainActor
struct MessageStatusBadgeLayoutTests {
    @Test func clockAndPlaneUseTheSameBadgeAndDistinctMarkings() throws {
        func bitmap(_ state: UserMessageStatusPresentation?) throws -> NSBitmapImageRep {
            let glyph = UserMessageStatusGlyph(status: try #require(state))
            let renderer = ImageRenderer(content: glyph)
            renderer.scale = 8
            return NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
        }
        let clock = try bitmap(.init(authoritativeStatus: "queued", legacyStatus: nil))
        let plane = try bitmap(.init(authoritativeStatus: nil, legacyStatus: nil, localDeliveryState: "Sending"))
        let middle = clock.pixelsWide / 2
        // Both statuses have an opaque circular base. Their marks differ at
        // the top of the clock hand, well away from the paper plane.
        #expect(clock.colorAt(x: middle, y: middle)?.alphaComponent == 1)
        #expect(clock.colorAt(x: 5, y: middle)?.alphaComponent == 1)
        #expect(plane.colorAt(x: 5, y: middle)?.alphaComponent == 1)
        #expect(plane.colorAt(x: 0, y: 0)?.alphaComponent == 0)
        #expect(clock.colorAt(x: middle, y: middle / 2) != plane.colorAt(x: middle, y: middle / 2))
        #expect(plane.colorAt(x: middle + 8, y: middle)?.alphaComponent == 1)
        #expect(clock.colorAt(x: 0, y: 0)?.alphaComponent == 0)
    }

    @Test func activeGlyphReusesLayersAndStopsWhenDetached() throws {
        let artwork = MotionArtwork()
        let processing = try #require(UserMessageStatusPresentation(authoritativeStatus: "processing", legacyStatus: nil))
        artwork.update(processing, attached: true)
        let dots = try #require(artwork.container.sublayers)
        #expect(dots.count == 3)
        let starts = dots.compactMap { $0.animation(forKey: "wave")?.beginTime }
        #expect(starts.count == 3 && starts == starts.sorted() && Set(starts).count == 3)
        artwork.update(processing, attached: true)
        #expect(artwork.container.sublayers == dots)
        #expect(dots.compactMap { $0.animation(forKey: "wave")?.beginTime } == starts)
        artwork.setAttached(false)
        #expect(dots.allSatisfy { $0.animationKeys()?.isEmpty != false })
        for kind in ["queued", "preparing"] {
            let status = try #require(UserMessageStatusPresentation(authoritativeStatus: kind, legacyStatus: nil))
            artwork.update(status, attached: true)
            #expect(artwork.container.sublayers?.isEmpty != false)
            #expect(artwork.container.animationKeys() == ["rotation"])
            artwork.setAttached(false)
            #expect(artwork.container.animationKeys()?.isEmpty != false)
        }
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
