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

    @Test func conflictSwipeOnlyRevealsDeleteAndNeverCommitsIt() {
        for unread in [true, false] {
            let options = PadSessionSwipeOptions(kind: .conflict, unread: unread)
            #expect(options.actions(leading: true).isEmpty)
            #expect(options.actions(leading: false) == [.delete])
            var pan = PadSessionSwipeMotion()
            pan.drag(220, options: options)
            #expect(pan.offset == 0)
            #expect(pan.release(velocity: 900, options: options).offset == 0)
            pan.drag(-500, options: options)
            let result = pan.release(velocity: -1000, options: options)
            #expect(result.offset == -PadSessionSwipeMotion.width(1))
            #expect(result.action == nil && !pan.armed)
            pan.settle(at: result.offset)
            pan.drag(120, options: options)
            #expect(pan.release(velocity: 500, options: options).offset == 0)
        }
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
    @Test func groupedPhoneSwipesClearTheGuideAndBothRowEdges() throws {
        for (scheme, scale, unread, dx, height) in [
            (ColorScheme.dark, 3, false, CGFloat(76), 55), // Rename below the project header.
            (.dark, 3, false, 76, 44), (.light, 2, true, 68, 55),
            (.dark, 3, true, 136, 55), (.light, 2, true, 205, 55),
            (.dark, 3, false, -136, 55), (.light, 2, false, -205, 55),
            (.light, 2, true, 205, 44), (.dark, 3, false, -205, 44),
            (.dark, 3, false, 76, 88), (.light, 2, true, 205, 88)
        ] {
            let options = PadSessionSwipeOptions(kind: .task, unread: unread)
            var motion = PadSessionSwipeMotion()
            motion.drag(dx, options: options)
            let leading = motion.offset > 0
            let distance = abs(motion.offset)
            let layout = PadSessionListRow(grouped: true, selected: false, showsSeparator: true)
            let row = Color.primary.frame(height: CGFloat(height))
                .padding(.leading, layout.titleLeadingInset(card: false))
                .modifier(layout)
                .offset(x: motion.offset)
                .overlay(alignment: leading ? .leading : .trailing) {
                    PadSessionSwipeButtons(options: options, leading: leading, distance: distance,
                                           armed: motion.armed, perform: { _ in })
                }
                .clipped()
                .padGroupGuide(phone: true, last: false)
                .frame(width: 288)
                .environment(\.layoutDirection, .leftToRight)
                .environment(\.dynamicTypeSize, height > 55 ? .accessibility3 : .large)
                .environment(\.colorScheme, scheme)
                .environment(\.displayScale, CGFloat(scale))
            let renderer = ImageRenderer(content: row)
            renderer.scale = CGFloat(scale)
            let image = try #require(renderer.cgImage)
            let bitmap = NSBitmapImageRep(cgImage: image)
            func alpha(_ x: Int, _ y: Int) -> CGFloat {
                bitmap.colorAt(x: x, y: y)?.alphaComponent ?? -1
            }
            #expect(image.width == 288 * scale && image.height == height * scale)
            for x in (24 * scale)..<(25 * scale) {
                #expect((0..<image.height).allSatisfy { (0.15...0.21).contains(alpha(x, $0)) })
            }
            #expect(((25 * scale)..<(30 * scale)).allSatisfy { x in
                (0..<image.height).allSatisfy { alpha(x, $0) == 0 }
            })
            // A clipped circle can still have a visible center. Check both diameters and the caption.
            let centers = motion.armed ? [Int(distance / 2)] : (distance == 136 ? [38, 98] : [38])
            for center in centers {
                let x = (leading ? 30 + center : 288 - center) * scale
                let slot = (x - 30 * scale)..<(x + 30 * scale)
                let top = try #require((0..<image.height).first { alpha(x, $0) > 0.8 })
                let end = try #require((top..<image.height).first { alpha(x, $0) <= 0.8 })
                let width = slot.filter { alpha($0, (top + end) / 2) > 0.8 }.count
                #expect(top >= 2 * scale)
                #expect(width >= 16 * scale)
                #expect(abs(width - (end - top)) <= 2)
                #expect(((end + 1)..<image.height).contains { y in
                    slot.contains { alpha($0, y) > 0.15 }
                })
                #expect(slot.allSatisfy { alpha($0, 0) == 0 && alpha($0, image.height - 1) == 0 })
            }
        }
    }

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
