import AppKit
import Testing
@testable import CorptieMac

struct CorptieStatusIconTests {
    @Test @MainActor
    func developmentBadgeKeepsOriginalFootprintAndIsCached() {
        let dev = CorptieStatusIcon.developmentImage
        #expect(dev === CorptieStatusIcon.developmentImage)
        #expect(dev.size == CorptieStatusIcon.image.size)
        #expect(dev.isTemplate)
        #expect(dev.representations.map(\.pixelsWide) == [18, 36, 54])
        #expect(dev.tiffRepresentation != CorptieStatusIcon.image.tiffRepresentation)
    }

    @Test @MainActor
    func menuBarMarkIsCachedMonochromeAndTransparentAtEveryScale() throws {
        let image = CorptieStatusIcon.image
        #expect(image === CorptieStatusIcon.image)
        #expect(image.isTemplate)
        #expect(image.size == NSSize(width: 18, height: 18))
        #expect(image.accessibilityDescription == CorptieAppEnvironment.appName)
        let representations = image.representations.compactMap { $0 as? NSBitmapImageRep }
        #expect(representations.map(\.pixelsWide) == [18, 36, 54])
        for bitmap in representations {
            var visible = 0
            var transparent = 0
            for y in 0..<bitmap.pixelsHigh {
                for x in 0..<bitmap.pixelsWide {
                    let color = try #require(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB))
                    if color.alphaComponent > 0.05 {
                        visible += 1
                        #expect(color.redComponent < 0.01)
                        #expect(color.greenComponent < 0.01)
                        #expect(color.blueComponent < 0.01)
                    } else { transparent += 1 }
                }
            }
            #expect(visible > bitmap.pixelsWide * 2)
            #expect(transparent > visible) // No opaque square tile.
            #expect(try #require(bitmap.colorAt(x: 0, y: 0)).alphaComponent == 0)
            #expect(try #require(bitmap.colorAt(x: bitmap.pixelsWide / 2,
                                              y: bitmap.pixelsHigh / 2)).alphaComponent > 0.5)
        }
    }
}
