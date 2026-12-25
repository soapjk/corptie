// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "CorptieConversation",
    defaultLocalization: "en",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [.library(name: "CorptieConversation", targets: ["CorptieConversation"])],
    dependencies: [
        .package(path: "../CorptieClientCore"),
        .package(url: "https://github.com/kean/Nuke.git", exact: "13.0.0"),
        .package(url: "https://github.com/swiftlang/swift-markdown.git", exact: "0.6.0"),
        .package(url: "https://github.com/mgriebling/SwiftMath.git", exact: "1.7.3")
    ],
    targets: [
        .target(name: "CorptieConversation", dependencies: [
            .product(name: "CorptieClientCore", package: "CorptieClientCore"),
            .product(name: "Nuke", package: "Nuke"),
            .product(name: "Markdown", package: "swift-markdown"),
            .product(name: "SwiftMath", package: "SwiftMath")
        ], resources: [.copy("Resources/DetailWeb"), .copy("Resources/InteractionWeb"), .process("Resources/Localization"), .copy("Resources/Monoton"),
                       .process("Resources/DeviceIcons.xcassets"),
                       .copy("Resources/AppleDeviceImages-LICENSE")]),
        .testTarget(name: "CorptieConversationTests", dependencies: ["CorptieConversation"])
    ]
)
