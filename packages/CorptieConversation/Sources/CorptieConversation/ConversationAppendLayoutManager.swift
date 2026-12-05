#if os(macOS)
import AppKit
#else
import UIKit
#endif
import QuartzCore

// The complete text remains available to TextKit for wrapping, selection and copy.
public final class ConversationAppendLayoutManager: NSLayoutManager {
    public struct Fade {
        public fileprivate(set) var characters: NSRange
        public let start: CFTimeInterval
    }
    public private(set) var fades: [Fade] = []
    public private(set) var first = 0
    var started = 0
    var frameTime: CFTimeInterval = 0

    public func schedule(_ text: NSString, from offset: Int, now: CFTimeInterval) {
        var index = offset
        while index < text.length {
            let cluster = text.rangeOfComposedCharacterSequence(at: index)
            if cluster.location < index {
                if fades.last?.characters.location == cluster.location {
                    fades[fades.count - 1].characters = cluster
                }
            } else {
                let start = Self.nextAppendStart(after: fades.last?.start, now: now)
                fades.append(Fade(characters: cluster, start: start))
            }
            index = NSMaxRange(cluster)
        }
    }

    public func advance(to now: CFTimeInterval) {
        frameTime = now
        let oldFirst = first
        while started < fades.count, fades[started].start <= now { started += 1 }
        while first < started, now - fades[first].start >= Self.fadeDuration { first += 1 }
        if oldFirst < started {
            invalidateDisplay(forCharacterRange: NSUnionRange(fades[oldFirst].characters, fades[started - 1].characters))
        }
        if first > 256 && first >= fades.count / 2 {
            fades.removeFirst(first)
            started -= first
            first = 0
        }
    }

    public override func drawGlyphs(forGlyphRange range: NSRange, at origin: CGPoint) {
        #if os(macOS)
        let graphicsContext = NSGraphicsContext.current?.cgContext
        #else
        let graphicsContext = UIGraphicsGetCurrentContext()
        #endif
        guard first < fades.count, let context = graphicsContext else {
            super.drawGlyphs(forGlyphRange: range, at: origin)
            return
        }
        var cursor = range.location
        let boundary = glyphIndexForCharacter(at: fades[first].characters.location)
        let clearEnd = min(NSMaxRange(range), boundary)
        if clearEnd > cursor {
            super.drawGlyphs(forGlyphRange: NSRange(location: cursor, length: clearEnd - cursor), at: origin)
            cursor = clearEnd
        }
        for fade in fades[first..<started] {
            let glyphs = NSIntersectionRange(range, glyphRange(forCharacterRange: fade.characters, actualCharacterRange: nil))
            let start = max(cursor, glyphs.location)
            guard NSMaxRange(glyphs) > start else { continue }
            context.saveGState()
            context.setAlpha(Self.appendOpacity(elapsed: frameTime - fade.start))
            super.drawGlyphs(forGlyphRange: NSRange(location: start, length: NSMaxRange(glyphs) - start), at: origin)
            context.restoreGState()
            cursor = NSMaxRange(glyphs)
        }
    }

    public static let fadeDuration: CFTimeInterval = 0.18

    public static func nextAppendStart(after last: CFTimeInterval?, now: CFTimeInterval) -> CFTimeInterval {
        max(now, last.map { $0 + 0.020 } ?? now)
    }

    public static func appendOpacity(elapsed: CFTimeInterval) -> CGFloat {
        let progress = min(1, max(0, elapsed / fadeDuration))
        return progress * progress * (3 - 2 * progress)
    }

    public func reset() {
        fades.removeAll()
        first = 0
        started = 0
    }
}
