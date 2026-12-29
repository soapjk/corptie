import SwiftUI
import CorptieClientCore

/// Give each family a random starting hue and space successive devices apart.
/// Allocation happens once per visible identity, independently of list order.
@MainActor
enum DeviceBadgeColors {
    private struct Family {
        var hue = Double.random(in: 0..<1)
        var assigned: [String: Color] = [:]

        mutating func color(for id: String) -> Color {
            if let existing = assigned[id] { return existing }
            let color = Color(hue: hue, saturation: 0.67, brightness: 0.86)
            hue = (hue + 0.381966).truncatingRemainder(dividingBy: 1)
            if assigned.count >= 512, let old = assigned.keys.first { assigned.removeValue(forKey: old) }
            assigned[id] = color
            return color
        }
    }

    private static var families: [DeviceIcon: Family] = [:]

    static func color(for id: String, icon: DeviceIcon) -> Color {
        families[icon, default: Family()].color(for: id)
    }
}

public struct DeviceBadge: View {
    private let icon: DeviceIcon?
    private let tint: Color
    private let side: CGFloat

    public init(id: String, icon: DeviceIcon?, side: CGFloat = 24) {
        self.icon = icon
        self.tint = icon.map { DeviceBadgeColors.color(for: id, icon: $0) } ?? .secondary
        self.side = side
    }

    public init(device: CloudDevice, current: Bool, side: CGFloat = 24) {
        self.init(id: device.id.uuidString.lowercased(), icon: current ? .local : device.displayIcon, side: side)
    }

    public var body: some View {
        Group {
            if let icon { Self.image(for: icon).resizable() }
            else { Image(systemName: "square.dashed").resizable().foregroundStyle(.gray) }
        }
            .scaledToFit()
            .frame(width: side * 0.70, height: side * 0.70)
            .frame(width: side, height: side)
            .background(tint.opacity(0.16), in: Circle())
            .background(.white, in: Circle())
            .accessibilityHidden(true)
    }

    #if os(macOS)
    private static var images: [DeviceIcon: Image] = [:]
    #endif

    // AppleDeviceImages 0.2.1, Sources/AppleDeviceImages/Fallback. Keep aliases
    // local to presentation so the device identity and its color stay intact.
    static func asset(for icon: DeviceIcon) -> (name: String, fileExtension: String) {
        switch icon {
        case .mac:
            ("device-imac", "png")
        case .macbook, .macBookNeo:
            ("device-macbook-air", "png")
        case .macMini, .macStudio, .macPro, .imac, .macBookAir, .macBookPro, .iphone, .ipad:
            ("device-" + icon.rawValue, "png")
        default:
            ("device-" + icon.rawValue, "svg")
        }
    }

    public static func image(for icon: DeviceIcon) -> Image {
        #if os(macOS)
        // Command-line SwiftPM copies the catalog as source. Xcode compiles it.
        if let cached = images[icon] { return cached }
        let (name, fileExtension) = asset(for: icon)
        let image: Image
        if let url = Bundle.module.url(forResource: name, withExtension: fileExtension,
                                       subdirectory: "DeviceIcons.xcassets/\(name).imageset"),
           let source = NSImage(contentsOf: url) {
            image = Image(nsImage: source)
        } else {
            image = Image(name, bundle: .module)
        }
        images[icon] = image
        return image
        #else
        return Image(asset(for: icon).name, bundle: .module)
        #endif
    }
}
