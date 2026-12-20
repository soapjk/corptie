import Testing
import SwiftUI
#if os(macOS)
import AppKit
#endif
@testable import CorptieMobileState

@MainActor
struct PadSessionSwipeTests {
    let task = PadSessionSwipeOptions(kind: .task, unread: true)

    @Test func actionsMatchTheSessionAndAvailableCommands() {
        let chat = PadSessionSwipeOptions(kind: .chat, unread: false)
        let archived = PadSessionSwipeOptions(kind: .archivedTask, unread: false)
        #expect(chat.actions(leading: true) == [.rename])
        #expect(chat.actions(leading: false) == [.delete])
        #expect(task.actions(leading: true) == [.read, .rename])
        #expect(task.actions(leading: false) == [.archive, .delete])
        #expect(archived.actions(leading: false) == [.restore, .delete])
    }

    @Test func distanceAndReleaseDirectionSettleAtTheCorrectEdge() {
        var pan = PadSessionSwipeMotion()
        pan.drag(-26, options: task)
        #expect(pan.offset == -26)
        #expect(pan.release(velocity: 0, options: task).offset == 0)
        #expect(pan.release(velocity: -600, options: task).offset == -136)
        pan.drag(-85, options: task)
        #expect(pan.release(velocity: 0, options: task).offset == -136)
        #expect(pan.release(velocity: 420, options: task).offset == 0)
        pan.settle(at: -136)
        pan.drag(50, options: task)
        #expect(pan.offset == -86)
        pan.drag(450, options: task)
        #expect(pan.offset == 0)
        #expect(!pan.armed)
        #expect(pan.release(velocity: 600, options: task).action == nil)
        pan.settle(at: 0)
        pan.drag(100, options: task)
        #expect(pan.release(velocity: 0, options: task).offset == 136)
    }

    @Test func fullSwipeHasResistanceHysteresisAndAnEscapePath() {
        var pan = PadSessionSwipeMotion()
        pan.drag(-200, options: task)
        #expect(pan.armed)
        #expect(pan.release(velocity: 0, options: task).action == .archive)
        pan.drag(-510, options: task)
        #expect(abs(pan.offset) < 220)
        pan.drag(-190, options: task)
        #expect(pan.armed)
        #expect(pan.release(velocity: 450, options: task).action == nil)
        pan.drag(-143, options: task)
        #expect(!pan.armed)
        #expect(pan.release(velocity: 0, options: task).action == nil)
        pan.drag(230, options: task)
        #expect(pan.release(velocity: 0, options: task).action == .read)
        pan.settle(at: 0)
        #expect(pan.offset == 0 && pan.origin == nil && !pan.armed)
        let archived = PadSessionSwipeOptions(kind: .archivedTask, unread: false)
        pan.drag(-230, options: archived)
        #expect(pan.release(velocity: -650, options: archived).action == .restore)
    }

    @Test func draggingNeverDeletesOrStartsRenaming() {
        let chat = PadSessionSwipeOptions(kind: .chat, unread: false)
        for direction: CGFloat in [-1, 1] {
            var pan = PadSessionSwipeMotion()
            pan.drag(direction * 600, options: chat)
            let result = pan.release(velocity: direction * 1000, options: chat)
            #expect(!pan.armed)
            #expect(result.action == nil)
            #expect(result.offset == direction * 76)
        }
        #expect(!PadSessionSwipeAction.delete.allowsFullSwipe)
    }

    #if os(macOS)
    @Test func actionsRevealFromTheCorrectEdgeAndStayInsideTheRow() throws {
        for leading in [true, false] {
            for distance: CGFloat in [68, 136, 205] {
                let buttons = PadSessionSwipeButtons(options: task, leading: leading, distance: distance,
                                                     armed: distance > 196, perform: { _ in })
                    .frame(width: 288, height: 74, alignment: leading ? .leading : .trailing)
                    .environment(\.layoutDirection, .leftToRight)
                    .environment(\.colorScheme, leading ? .light : .dark)
                let image = try #require(ImageRenderer(content: buttons).cgImage)
                let bitmap = NSBitmapImageRep(cgImage: image)
                func visible(at distance: Int) -> Bool {
                    let x = leading ? distance : image.width - distance - 1
                    return (0..<image.height).contains { (bitmap.colorAt(x: x, y: $0)?.alphaComponent ?? 0) > 0.3 }
                }
                #expect(image.width == 288 && image.height == 74)
                #expect(!visible(at: Int(distance) + 1))
                #expect(visible(at: 38) == (distance <= 196))
                #expect(visible(at: 98) == (distance >= 136))
            }
        }
    }
    #endif
}
