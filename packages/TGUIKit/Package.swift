// swift-tools-version: 5.9
import PackageDescription

// Telegram macOS 580fadbd038c8c83268fa4954e9968004c1521fb.
// SwiftSignalKit from Telegram iOS 24638bc69bd083981b178dd1e7f921eebbf7fc46.
// Includes the prototype's ChatReadingSpace exports, disabled window saving
// and reduced color-space diagnostics. Only the image client is linked.
let package = Package(
    name: "TGUIKit",
    platforms: [.macOS(.v14)],
    products: [.library(name: "TGUIKit", targets: ["TGUIKit"])],
    targets: [
        .target(name: "Strings"),
        .target(name: "Colors", dependencies: ["Strings"]),
        .target(name: "ColorPalette", dependencies: ["Colors"]),
        .target(name: "KeyboardKey"),
        .target(name: "ObjcUtils", publicHeadersPath: "."),
        .target(name: "SwiftSignalKit"),
        .target(name: "ImageDecodeTransport"),
        .target(name: "ImageDecodeXPC", dependencies: ["ImageDecodeTransport"]),
        .target(name: "TGUIKit", dependencies: ["ImageDecodeXPC", "SwiftSignalKit", "ColorPalette", "KeyboardKey", "ObjcUtils"])
    ]
)
