import CoreText
import SwiftUI
import Testing
@testable import CorptieConversation
#if os(macOS)
import AppKit
#endif

@MainActor
struct ProjectAvatarTests {
    @Test func projectPatternsAreRepeatableAndVaried() {
        let patterns = (0..<96).map { ProjectAvatarPattern(projectID: "work:\($0)") }
        #expect(patterns.first == ProjectAvatarPattern(projectID: "work:0"))
        #expect(Set(patterns.map(\.spectrumIndex)) == Set(ProjectAvatarPattern.spectra.indices))
        #expect(Set(patterns.map(\.start)).count == 4)
        // Projects with the same spectrum can still have a different glow.
        #expect(patterns.dropFirst().contains { $0.spectrumIndex == patterns[0].spectrumIndex && $0 != patterns[0] })
    }

    @Test func projectNamesKeepTheExistingAbbreviations() {
        #expect(DefaultAvatarInitials.make(from: "山行计划") == "山行")
        #expect(DefaultAvatarInitials.make(from: "Corptie") == "CO")
        #expect(DefaultAvatarInitials.make(from: "Weekly Review") == "WR")
        #expect(DefaultAvatarInitials.make(from: " 7 ") == "7")
        #expect(DefaultAvatarInitials.make(from: "!!!", fallback: "?") == "?")
    }

    @Test func projectLetteringUsesMonotonAndBoldSimplifiedXingkai() throws {
        let descriptor = try #require(ProjectAvatarLettering.monoton)
        let face = CTFontCreateWithFontDescriptor(descriptor, 16, nil)
        #expect(CTFontCopyPostScriptName(face) as String == "Monoton-Regular")
        let characters = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".utf16)
        var glyphs = [CGGlyph](repeating: 0, count: characters.count)
        let supported = CTFontGetGlyphsForCharacters(face, characters, &glyphs, characters.count)
        #expect(supported)

        let system = Font.system(size: 8, weight: .medium)
        let xingkai = CTFontCreateWithName("STXingkaiSC-Bold" as CFString, 22 * 0.39, nil)
        let available = CTFontCopyPostScriptName(xingkai) as String == "STXingkaiSC-Bold"
        for initials in ["山行", "播客", "云2", "A股"] {
            #expect(ProjectAvatarLettering.font(for: initials, size: 22) == (available ? Font(xingkai) : system))
        }
        #expect(ProjectAvatarLettering.font(for: "É", size: 22) == system)
        for initials in ["CO", "7"] {
            #expect(ProjectAvatarLettering.font(for: initials, size: 22) != system)
        }
    }

    #if os(macOS)
    private func render(_ avatar: some View, scheme: ColorScheme = .light) throws -> NSBitmapImageRep {
        let renderer = ImageRenderer(content: avatar.environment(\.colorScheme, scheme))
        renderer.scale = 3
        return NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
    }

    @Test func roundLetterRendersMonotonParallelLines() throws {
        let image = try render(ObjectiveAvatarView(objectiveID: "work:one", name: "O", size: 38,
                                                   style: .projectCircle))
        var stripes = 0
        var wasWhite = false
        for x in 0..<image.pixelsWide {
            let pixel = try #require(image.colorAt(x: x, y: image.pixelsHigh / 2)?.usingColorSpace(.sRGB))
            let white = min(pixel.redComponent, pixel.greenComponent, pixel.blueComponent) > 0.7
            if white && !wasWhite { stripes += 1 }
            wasWhite = white
        }
        // A system-font fallback would draw only one stroke on each side of the O.
        #expect(stripes >= 6)
    }

    @Test func whiteInitialsRemainLegibleAcrossTheSpectra() throws {
        let white = MessageTextCardPalette.RGB(red: 1, green: 1, blue: 1)
        for index in 0..<96 {
            let pattern = ProjectAvatarPattern(projectID: "work:\(index)")
            let bitmap = try render(pattern.background(size: 30).frame(width: 30, height: 30))
            var minimumContrast = Double.infinity
            // Check the region behind the two letters, including the corners of CJK glyphs.
            for y in stride(from: 29, through: 60, by: 2) {
                for x in stride(from: 13, through: 76, by: 2) {
                    let pixel = try #require(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
                    let rgb = MessageTextCardPalette.RGB(red: pixel.redComponent, green: pixel.greenComponent,
                                                         blue: pixel.blueComponent)
                    let contrast = MessageTextCardPalette.contrastRatio(foreground: white, background: rgb)
                    minimumContrast = min(minimumContrast, contrast)
                }
            }
            #expect(minimumContrast >= 4.5, "Insufficient contrast for work:\(index)")
        }
    }

    @Test func adjacentColorsBlendWithoutHardSeams() throws {
        var sampled = Set<Int>()
        for index in 0..<96 {
            let pattern = ProjectAvatarPattern(projectID: "work:\(index)")
            guard sampled.insert(pattern.spectrumIndex).inserted else { continue }
            let image = try render(pattern.background(size: 38).frame(width: 38, height: 38))
            // Cross both bright spots, staying inside the antialiased rim.
            let edge = image.pixelsWide
            let y = pattern.start.y > 0.5 ? edge / 6 : edge * 5 / 6
            let row = try (edge / 6 ... edge * 5 / 6).map { x in
                try #require(image.colorAt(x: x, y: y)?.usingColorSpace(.sRGB))
            }
            // A sharp join creates a spike relative to the samples two pixels either side.
            var peakDeviation: CGFloat = 0
            for channel in [\NSColor.redComponent, \NSColor.greenComponent, \NSColor.blueComponent] {
                let values = row.map { $0[keyPath: channel] }
                for x in 2..<(values.count - 2) {
                    let midpoint = (values[x - 2] + values[x + 2]) / 2
                    peakDeviation = max(peakDeviation, abs(values[x] - midpoint))
                }
            }
            #expect(peakDeviation < 0.04, "Abrupt transition in spectrum \(pattern.spectrumIndex)")
        }
        #expect(sampled.count == ProjectAvatarPattern.spectra.count)
    }

    @Test func phoneCirclesKeepTheirGlowAcrossNamesSizesAndAppearances() throws {
        for size: CGFloat in [22, 24, 28, 38] {
            var reference: [NSColor]?
            for scheme in [ColorScheme.light, .dark] {
                let avatar = ObjectiveAvatarView(objectiveID: "work:one",
                    name: scheme == .light ? "山行计划" : "New name", size: size, style: .projectCircle)
                let bitmap = try render(avatar, scheme: scheme)
                let edge = Int(size * 3)
                #expect(bitmap.pixelsWide == edge)
                #expect(bitmap.pixelsHigh == edge)
                #expect(bitmap.colorAt(x: edge / 10, y: edge / 10)?.alphaComponent == 0)
                let hasWhiteLettering = (edge / 3 ... edge * 2 / 3).contains { y in
                    (edge / 6 ... edge * 5 / 6).contains { x in
                        guard let pixel = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { return false }
                        return min(pixel.redComponent, pixel.greenComponent, pixel.blueComponent) > 0.98
                    }
                }
                #expect(hasWhiteLettering)
                var samples: [NSColor] = []
                for y in [edge / 6, edge * 5 / 6] {
                    for x in [edge / 4, edge / 2, edge * 3 / 4] {
                        samples.append(try #require(bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB)))
                    }
                }
                #expect(samples.allSatisfy { $0.alphaComponent == 1 })
                #expect(samples.contains { $0.brightnessComponent > 0.5 && $0.saturationComponent > 0.6 })
                #expect(samples.contains { $0.brightnessComponent < 0.12 })
                if let reference { #expect(samples == reference) }
                reference = samples
            }
        }
    }

    @Test func wideInitialsFitInsideTheCircleWithoutCrowdingTheEdge() throws {
        for size: CGFloat in [22, 38] {
            for name in ["WW", "播客"] {
                let avatar = ObjectiveAvatarView(objectiveID: "work:one", name: name, size: size, style: .projectCircle)
                let bitmap = try render(avatar)
                let edge = bitmap.pixelsWide
                let letterColumns = (0..<edge).filter { x in
                    (edge / 4 ... edge * 3 / 4).contains { y in
                        guard let pixel = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { return false }
                        return min(pixel.redComponent, pixel.greenComponent, pixel.blueComponent) > 0.9
                    }
                }
                let left = try #require(letterColumns.first)
                let right = try #require(letterColumns.last)
                #expect(left >= edge / 10)
                #expect(right < edge - edge / 10)
                #expect(right - left > edge / 2)
            }
        }
    }

    @Test func desktopAndMobileGenerateIdenticalProjectMarks() throws {
        for name in ["山行", "播客", "CO", "A股"] {
            let desktop = try render(ObjectiveAvatarView(objectiveID: "one", name: name, size: 38))
            let phone = try render(ObjectiveAvatarView(objectiveID: "one", name: name, size: 38,
                                                      style: .projectCircle))
            let pixels = try #require(desktop.tiffRepresentation)
            #expect(pixels == phone.tiffRepresentation)
        }
    }

    @Test func customLogoFitsInsideCircleAndStandardIconsKeepTheirInset() throws {
        let circle = ObjectiveAvatarView(objectiveID: "one", name: "Work", size: 38,
                                         picture: Color.red, style: .projectCircle)
        let image = try render(circle)
        #expect(image.colorAt(x: 2, y: 2)?.alphaComponent == 0)
        let center = try #require(image.colorAt(x: 57, y: 57))
        #expect(center.alphaComponent == 1)
        #expect(image.colorAt(x: 19, y: 19) == center)
        #expect(image.colorAt(x: 57, y: 4) != center)

        let custom = try render(ObjectiveAvatarView(objectiveID: "one", name: "Work", size: 38, picture: Color.red))
        #expect(custom.colorAt(x: 57, y: 4)?.alphaComponent == 0)
        #expect(custom.colorAt(x: 57, y: 57) == center)
        let original = try render(ObjectiveAvatarView(objectiveID: "one", name: "Work", size: 38, style: .appIcon))
        // The standard 32 pt icon sits in a 38 pt slot, leaving 9 pixels per side at 3x.
        let opaqueRows = (0..<original.pixelsHigh).filter {
            original.colorAt(x: 57, y: $0)?.alphaComponent == 1
        }
        #expect(opaqueRows == Array(9..<105))
        #expect(original.colorAt(x: 9, y: 9)?.alphaComponent == 0)
        #expect(original.colorAt(x: 20, y: 20)?.alphaComponent == 1)
    }
    #endif
}
