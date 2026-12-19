// swift-tools-version: 6.0

import PackageDescription
import Foundation

let developmentInfo = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .appendingPathComponent("DevelopmentInfo.plist").path

// --filter selects cases after compilation. Narrow the graph first for focused runs.
let suite = ProcessInfo.processInfo.environment["CORPTIE_MAC_TEST_SUITE"] ?? "all"
let suites: [(String, Target)] = [
    ("app", .testTarget(name: "CorptieMacTests", dependencies: ["CorptieMac"], path: "Tests/CopetsMacTests")),
    ("composer", .testTarget(name: "MacComposerTests", dependencies: ["CorptieMac"])),
    ("resize", .testTarget(name: "MacResizeTests", dependencies: ["CorptieMac", "MacTestSupport"])),
    ("session", .testTarget(name: "MacSessionTests", dependencies: ["CorptieMac", "MacTestSupport"])),
    ("timeline", .testTarget(name: "MacTimelineTests", dependencies: ["CorptieMac", "MacTestSupport"])),
    ("workspace", .testTarget(name: "MacWorkspaceTests", dependencies: ["CorptieMac", "WorktreeDiagnosticInteractionHarness"])),
    ("computer", .testTarget(name: "CorptieComputerUseTests", dependencies: ["CorptieComputerUse"]))
]
let selectedTests = suites.filter { suite == "all" || $0.0 == suite }.map { $0.1 }
guard !selectedTests.isEmpty else {
    fatalError("Invalid CORPTIE_MAC_TEST_SUITE '\(suite)'. Use all or " + suites.map { $0.0 }.joined(separator: ", "))
}

let package = Package(
    name: "CorptieMac",
    defaultLocalization: "en",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "CorptieMac", targets: ["CorptieMacEntry"]),
        .executable(name: "CorptieComputerUse", targets: ["CorptieComputerUse"])
    ],
    dependencies: [
        .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.10.1"),
        .package(path: "../../packages/CorptieClientCore"),
        .package(path: "../../packages/CorptieConversation"),
        .package(path: "../../packages/TGUIKit"),
        .package(url: "https://github.com/gonzalezreal/swift-markdown-ui", from: "2.4.1"),
        .package(url: "https://github.com/tevelee/SwiftUI-Flow", exact: "3.1.1")
    ],
    targets: [
        .executableTarget(
            name: "CorptieComputerUse",
            path: "Sources/CorptieComputerUse",
            linkerSettings: [.linkedFramework("AppKit"), .linkedFramework("ApplicationServices"), .linkedFramework("ScreenCaptureKit")]
        ),
        .target(
            name: "RectanglePacking",
            path: "Sources/RectanglePacking",
            exclude: ["vendor/Readme.txt"],
            publicHeadersPath: "include",
            // Keep the geometry kernel optimized in Development as well;
            // Swift UI code and diagnostics retain their normal build mode.
            cxxSettings: [.unsafeFlags(["-O2"])]
        ),
        .executableTarget(
            name: "CorptieMacEntry",
            dependencies: ["CorptieMac"],
            linkerSettings: [
                // Keep debugger launches consistent with the signed development bundle.
                .unsafeFlags(["-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist",
                              "-Xlinker", developmentInfo], .when(configuration: .debug))
            ]
        ),
        .target(
            name: "CorptieMac",
            dependencies: [
                .product(name: "Sparkle", package: "Sparkle"),
                .product(name: "CorptieClientCore", package: "CorptieClientCore"),
                .product(name: "CorptieClientSecurity", package: "CorptieClientCore"),
                .product(name: "CorptieConversation", package: "CorptieConversation"),
                .product(name: "TGUIKit", package: "TGUIKit"),
                "RectanglePacking",
                .product(name: "MarkdownUI", package: "swift-markdown-ui"),
                .product(name: "Flow", package: "SwiftUI-Flow")
            ],
            path: "Sources/CopetsMac",
            exclude: [
                "Resources/AppIcon.icns",
                "Resources/AppIcon.iconset"
            ],
            resources: [
                .copy("Resources/AppIcon.png"),
                .copy("Resources/ProviderIcons"),
                .copy("Resources/BuiltinRoleAvatars"),
                .process("Resources/en.lproj"),
                .process("Resources/zh-Hans.lproj")
            ],
            linkerSettings: [
                .linkedFramework("WebKit"),
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("UserNotifications"),
                .linkedLibrary("sqlite3")
            ]
        )
    ] + selectedTests,
    cxxLanguageStandard: .cxx11
)

if ["all", "timeline", "resize", "session"].contains(suite) {
    package.targets.append(.target(name: "MacTestSupport", path: "Tests/MacTestSupport"))
}
if suite == "all" || suite == "workspace" {
    package.targets.append(.executableTarget(
        name: "WorktreeDiagnosticInteractionHarness",
        dependencies: [.product(name: "CorptieConversation", package: "CorptieConversation")],
        path: "Tests/WorktreeDiagnosticInteractionHarness"
    ))
}
