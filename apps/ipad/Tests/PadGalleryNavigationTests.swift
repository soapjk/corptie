import Foundation
import Testing
@testable import CorptieMobileState

struct PadGalleryNavigationTests {
    @Test func initialDirectionAndZoomChooseOneGesture() {
        for x: CGFloat in [-450, 450] {
            #expect(PadGalleryNavigation.gesture(velocity: CGPoint(x: x, y: 90), zoomed: false) == .page)
            #expect(PadGalleryNavigation.gesture(velocity: CGPoint(x: x, y: 90), zoomed: true) == .pan)
        }
        let downward = CGPoint(x: 80, y: 550)
        #expect(PadGalleryNavigation.gesture(velocity: downward, zoomed: false) == .dismiss)
        #expect(PadGalleryNavigation.gesture(velocity: downward, zoomed: true) == .pan)
        #expect(PadGalleryNavigation.gesture(velocity: CGPoint(x: 20, y: -300), zoomed: false) == .ignore)
        #expect(PadGalleryNavigation.gesture(velocity: .zero, zoomed: false) == .ignore)
    }

    @Test func shortPullSpringsBackUnlessDeliberatelyFlungDown() {
        #expect(!PadGalleryNavigation.shouldDismiss(distance: 119, velocity: 0))
        #expect(!PadGalleryNavigation.shouldDismiss(distance: 47, velocity: 1_800))
        #expect(!PadGalleryNavigation.shouldDismiss(distance: 80, velocity: -1_200))
        #expect(PadGalleryNavigation.shouldDismiss(distance: 48, velocity: 900))
        #expect(PadGalleryNavigation.shouldDismiss(distance: 120, velocity: 0))
    }

    @Test func onlyCurrentAndAdjacentPhotosArePreparedIncludingPastFourthThumbnail() {
        #expect(PadGalleryNavigation.previewIndices(selection: 0, count: 1) == 0..<1)
        #expect(PadGalleryNavigation.previewIndices(selection: 0, count: 6) == 0..<2)
        #expect(PadGalleryNavigation.previewIndices(selection: 3, count: 6) == 2..<5)
        #expect(PadGalleryNavigation.previewIndices(selection: 5, count: 6) == 4..<6)
    }
}
