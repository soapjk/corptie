import CoreText
import Foundation
import Observation
import SwiftUI

/// Deterministic gradient palette shared by every objective avatar (Project, Agent, Session).
/// Pure value maths: no platform image or colour types so both apps derive identical hues.
public struct DefaultAvatarGradientStyle: Equatable, Hashable, Sendable {
    public let familyHue: Int
    public let primaryHue: Int
    public let hueSpan: Int
    public let directionIndex: Int
    public let toneIndex: Int

    public static func make(seed: String) -> DefaultAvatarGradientStyle {
        make(familySeed: seed, variationSeed: seed)
    }

    public static func make(familySeed: String, variationSeed: String) -> DefaultAvatarGradientStyle {
        let familyHash = stableHash(normalizedSeed(familySeed))
        let variationHash = stableHash(normalizedSeed(variationSeed))
        let familyHue = Int(familyHash % 3_600)
        let variantIndex = Int(variationHash % UInt64(hueOffsets.count))
        let primaryHue = positiveModulo(familyHue + hueOffsets[variantIndex], 3_600)
        return DefaultAvatarGradientStyle(
            familyHue: familyHue,
            primaryHue: primaryHue,
            hueSpan: 360 + Int((familyHash >> 12) % 160),
            directionIndex: Int((variationHash >> 16) % UInt64(directions.count)),
            toneIndex: Int((variationHash >> 24) % UInt64(tones.count))
        )
    }

    public var gradient: LinearGradient {
        let middleHue = (primaryHue + hueSpan / 2) % 3_600
        let secondaryHue = (primaryHue + hueSpan) % 3_600
        let direction = Self.directions[directionIndex]
        let tone = Self.tones[toneIndex]
        return LinearGradient(
            colors: [
                Self.color(hue: primaryHue, saturation: tone.saturation - 0.04, brightness: tone.brightness + 0.08),
                Self.color(hue: middleHue, saturation: tone.saturation, brightness: tone.brightness),
                Self.color(hue: secondaryHue, saturation: tone.saturation + 0.04, brightness: tone.brightness - 0.10)
            ],
            startPoint: direction.start,
            endPoint: direction.end
        )
    }

    // Variants stay within a 54-degree workspace family, while adjacent slots
    // remain 18 degrees apart so sessions do not collapse into near-identical hues.
    private static let hueOffsets = [-270, -90, 90, 270]

    private static let tones: [(saturation: Double, brightness: Double)] = [
        (0.68, 0.84),
        (0.80, 0.78)
    ]

    private static let directions: [(start: UnitPoint, end: UnitPoint)] = [
        (.topLeading, .bottomTrailing),
        (.bottomLeading, .topTrailing),
        (.top, .bottom),
        (.leading, .trailing),
        (UnitPoint(x: 0.15, y: 0), UnitPoint(x: 0.85, y: 1)),
        (UnitPoint(x: 0, y: 0.75), UnitPoint(x: 1, y: 0.25))
    ]

    private static func normalizedSeed(_ seed: String) -> String {
        let normalized = seed
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .precomposedStringWithCanonicalMapping
        return normalized.isEmpty ? "defaultavatar" : normalized
    }

    private static func positiveModulo(_ value: Int, _ divisor: Int) -> Int {
        let remainder = value % divisor
        return remainder >= 0 ? remainder : remainder + divisor
    }

    fileprivate static func stableHash(_ seed: String) -> UInt64 {
        let hash = seed.utf8.reduce(UInt64(14_695_981_039_346_656_037)) { hash, byte in
            (hash ^ UInt64(byte)) &* 1_099_511_628_211
        }
        var mixed = hash
        mixed ^= mixed >> 30
        mixed &*= 0xbf58_476d_1ce4_e5b9
        mixed ^= mixed >> 27
        mixed &*= 0x94d0_49bb_1331_11eb
        mixed ^= mixed >> 31
        return mixed
    }

    private static func color(hue: Int, saturation: Double, brightness: Double) -> Color {
        Color(hue: Double(hue) / 3_600, saturation: saturation, brightness: brightness)
    }
}

public enum DefaultAvatarInitials {
    public static func make(from value: String, fallback: String = "A") -> String {
        let words = value
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber })
            .filter { !$0.isEmpty }
        if words.count > 1 {
            let initials = words.prefix(2).compactMap(\.first)
            if !initials.isEmpty {
                return String(initials).uppercased()
            }
        }
        let compact = value
            .filter { $0.isLetter || $0.isNumber }
            .prefix(2)
        return compact.isEmpty ? fallback : String(compact).uppercased()
    }
}

public struct DefaultInitialAvatarView: View {
    public let familySeed: String
    public let variationSeed: String
    public let initials: String
    public let size: CGFloat

    public init(seed: String, initials: String, size: CGFloat) {
        self.init(familySeed: seed, variationSeed: seed, initials: initials, size: size)
    }

    public init(familySeed: String, variationSeed: String, initials: String, size: CGFloat) {
        self.familySeed = familySeed
        self.variationSeed = variationSeed
        self.initials = initials
        self.size = size
    }

    public var body: some View {
        ZStack {
            Circle()
                .fill(DefaultAvatarGradientStyle.make(familySeed: familySeed, variationSeed: variationSeed).gradient)
            Circle()
                .fill(RadialGradient(colors: [Color.white.opacity(0.26), Color.clear],
                                     center: .topLeading, startRadius: 0, endRadius: size * 0.78))
            Text(initials)
                .font(.system(size: max(8, size * 0.29), weight: .bold, design: .rounded))
                .foregroundStyle(Color.white)
                .shadow(color: Color.black.opacity(0.24), radius: 1, y: 1)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}

public enum MacOSAppIconGeometry {
    public static let cornerRadiusRatio: CGFloat = 0.2237

    public static func cornerRadius(for size: CGFloat) -> CGFloat {
        max(0, size * cornerRadiusRatio)
    }
}

public struct MacOSAppIconShape: Shape {
    public init() {}
    public func path(in rect: CGRect) -> Path {
        RoundedRectangle(
            cornerRadius: MacOSAppIconGeometry.cornerRadius(for: min(rect.width, rect.height)),
            style: .continuous
        )
        .path(in: rect)
    }
}

public enum ObjectiveAvatarGeometry {
    public static let visualScale: CGFloat = 0.86

    public static func displaySize(for layoutSize: CGFloat) -> CGFloat {
        max(0, floor(layoutSize * visualScale))
    }
}

public enum ObjectiveAvatarStyle: Sendable {
    case appIcon
    /// Generate a project circle, preserving the inset app-icon treatment for uploaded artwork.
    case project
    case projectCircle
}

/// Each project gets a stable arrangement of overlapping, softly diffused colors.
struct ProjectAvatarPattern: Equatable {
    struct Spectrum {
        let tail: Gradient
        let middle: Gradient
        let tip: Gradient

        // Sample a Gaussian once. No blur pass, offscreen image or per-row stop generation.
        private static let falloff = (0...16).map { step in
            let radius = Double(step) / 16
            return exp(-6 * radius * radius)
        }

        init(_ tailHue: Double, _ middleHue: Double, _ tipHue: Double, saturation: Double = 0.93) {
            let body = Color(hue: middleHue / 360, saturation: saturation, brightness: 0.83)
            let light = Color(hue: tipHue / 360, saturation: min(saturation, 0.78), brightness: 0.98)
            // The far glow fades to an opaque ink color underneath the two brighter ones.
            tail = Gradient(colors: Self.falloff.map {
                Color(hue: tailHue / 360, saturation: 0.86, brightness: 0.032 + 0.54 * $0)
            })
            middle = Gradient(colors: Self.falloff.map { body.opacity($0) })
            tip = Gradient(colors: Self.falloff.map { light.opacity($0) })
        }
    }

    static let spectra = [
        Spectrum(252, 224, 171), // Cobalt and mint
        Spectrum(271, 338, 34),  // Raspberry and apricot
        Spectrum(228, 276, 323), // Violet and pink
        Spectrum(277, 205, 166, saturation: 0.68), // Ocean blue and seafoam
        Spectrum(338, 12, 46),   // Vermilion and amber
        Spectrum(316, 241, 195), // Ultramarine and ice blue
        Spectrum(15, 326, 280),  // Magenta and lilac
        Spectrum(212, 181, 75, saturation: 0.69)  // Aqua and citron
    ]

    let spectrumIndex: Int
    let start: UnitPoint
    private let middle: UnitPoint
    private let tip: UnitPoint

    init(projectID: String) {
        let seed = DefaultAvatarGradientStyle.stableHash(projectID)
        spectrumIndex = Int(seed % UInt64(Self.spectra.count))
        let right = seed & 0x100 != 0
        let top = seed & 0x200 != 0
        let offset = CGFloat((seed >> 10) & 7) / 7
        func point(_ x: CGFloat, _ y: CGFloat) -> UnitPoint {
            UnitPoint(x: right ? x : 1 - x, y: top ? y : 1 - y)
        }
        start = point(0.21, 0.80)
        middle = point(0.51 + 0.075 * offset, 0.20 - 0.035 * offset)
        tip = point(0.675 + 0.08 * offset, 0.11 + 0.05 * offset)
    }

    func background(size: CGFloat) -> some View {
        let colors = Self.spectra[spectrumIndex]
        return Circle()
            .fill(RadialGradient(gradient: colors.tail, center: start, startRadius: 0, endRadius: size * 0.50))
            .fill(RadialGradient(gradient: colors.middle, center: middle, startRadius: 0, endRadius: size * 0.39))
            .fill(RadialGradient(gradient: colors.tip, center: tip, startRadius: 0, endRadius: size * 0.34))
    }
}

@MainActor
@Observable
private final class ProjectXingkai {
    static let shared = ProjectXingkai()
    private static let name = "STXingkaiSC-Bold"
    private(set) var face: CTFont?

    private static func installedFace() -> CTFont? {
        let font = CTFontCreateWithName(name as CFString, 16, nil)
        return CTFontCopyPostScriptName(font) as String == name ? font : nil
    }

    private init() {
        face = Self.installedFace()
        guard face == nil else { return }
        // One system request for the entire list. Only rows using Chinese initials observe it.
        let descriptor = CTFontDescriptorCreateWithNameAndSize(Self.name as CFString, 16)
        CTFontDescriptorMatchFontDescriptorsWithProgressHandler([descriptor] as CFArray, nil) { @Sendable state, _ in
            if state == .didFinish {
                Task { @MainActor in ProjectXingkai.shared.face = ProjectXingkai.installedFace() }
            }
            return true
        }
    }
}

@MainActor
enum ProjectAvatarLettering {
    // Load once on first use, without registering the font for other parts of the app.
    static let monoton: CTFontDescriptor? = {
        guard let url = Bundle.module.url(forResource: "Monoton-Regular", withExtension: "ttf",
                                          subdirectory: "Monoton") else { return nil }
        return (CTFontManagerCreateFontDescriptorsFromURL(url as CFURL) as? [CTFontDescriptor])?.first
    }()

    static func font(for initials: String, size: CGFloat) -> Font {
        if initials.utf8.allSatisfy({ $0 < 128 }), let monoton {
            let pointSize = max(10, size * (initials.utf8.count == 1 ? 0.48 : 0.41))
            return Font(CTFontCreateWithFontDescriptor(monoton, pointSize, nil))
        }
        if initials.unicodeScalars.contains(where: { $0.properties.isIdeographic }),
           let face = ProjectXingkai.shared.face {
            return Font(CTFontCreateCopyWithAttributes(face, max(8, size * 0.39), nil, nil))
        }
        return .system(size: max(8, size * 0.35), weight: .medium)
    }
}

/// Callers supply the image leaf. All platforms share the generated project mark.
public struct ObjectiveAvatarView<Picture: View>: View {
    public let objectiveID: String
    public let name: String
    public let size: CGFloat
    private let picture: Picture?
    private let style: ObjectiveAvatarStyle

    public init(objectiveID: String, name: String, size: CGFloat, picture: Picture?,
                style: ObjectiveAvatarStyle = .project) {
        self.objectiveID = objectiveID
        self.name = name
        self.size = size
        self.picture = picture
        self.style = style
    }

    public var body: some View {
        switch style {
        case .project where picture == nil: projectCircle
        case .appIcon, .project: appIcon
        case .projectCircle: projectCircle
        }
    }

    @ViewBuilder private var projectCircle: some View {
        if let picture {
            // Fit even the corners of a square logo inside the circle.
            picture.frame(width: size * 0.70, height: size * 0.70)
                .frame(width: size, height: size)
                .background(Color.secondary.opacity(0.14), in: Circle())
        } else {
            let initials = DefaultAvatarInitials.make(from: name, fallback: "?")
            Text(initials)
                .font(ProjectAvatarLettering.font(for: initials, size: size))
                .foregroundStyle(.white)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .padding(.horizontal, size * 0.12)
                .frame(width: size, height: size)
                .background { ProjectAvatarPattern(projectID: objectiveID).background(size: size) }
        }
    }

    private var appIcon: some View {
        let displaySize = ObjectiveAvatarGeometry.displaySize(for: size)
        return ZStack {
            if let picture {
                picture
            } else {
                MacOSAppIconShape()
                    .fill(DefaultAvatarGradientStyle.make(familySeed: name, variationSeed: objectiveID).gradient)
                MacOSAppIconShape()
                    .fill(RadialGradient(colors: [Color.white.opacity(0.26), Color.clear],
                                         center: .topLeading, startRadius: 0, endRadius: displaySize * 0.78))
                Text(DefaultAvatarInitials.make(from: name, fallback: "?"))
                    .font(.system(size: max(8, displaySize * 0.29), weight: .bold, design: .rounded))
                    .foregroundStyle(Color.white)
                    .shadow(color: Color.black.opacity(0.24), radius: 1, y: 1)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
            }
        }
        .frame(width: displaySize, height: displaySize)
        .clipShape(MacOSAppIconShape())
        .frame(width: size, height: size)
    }
}

extension ObjectiveAvatarView where Picture == EmptyView {
    public init(objectiveID: String, name: String, size: CGFloat, style: ObjectiveAvatarStyle = .project) {
        self.init(objectiveID: objectiveID, name: name, size: size, picture: nil, style: style)
    }
}
