import AppKit
import SwiftUI
import Testing
import CorptieConversation
@testable import CorptieMac

@MainActor
struct BuiltinRoleAvatarTests {
    @Test func stableReferencesMatchTheBackendAndKeepUploads() {
        #expect(BuiltinRoleAvatarCatalog.ids.count == 6)
        #expect(BuiltinRoleAvatarCatalog.ids.contains(BuiltinRoleAvatarCatalog.id(from: BuiltinRoleAvatarCatalog.defaultReference(roleID: "agent:ordinary")) ?? ""))
        #expect(BuiltinRoleAvatarCatalog.defaultReference(roleID: "a") == BuiltinRoleAvatarCatalog.prefix + "ink-boy")
        var role = Role(roleId: "role:stable", name: "First", description: "", status: "available", systemPrompt: "",
                        capabilities: [], createdAt: "", updatedAt: "")
        let fallback = role.resolvedAvatarPath
        role.name = "Renamed"
        #expect(role.resolvedAvatarPath == fallback)
        role.avatarPath = "/tmp/custom.png"
        #expect(role.resolvedAvatarPath == "/tmp/custom.png")
        role.avatarPath = BuiltinRoleAvatarCatalog.prefix + "robot-16"
        #expect(role.resolvedAvatarPath == BuiltinRoleAvatarCatalog.prefix + "robot-16")
    }

    @Test func allIllustrationsRenderAndShareTheStaticCache() async throws {
        _ = NSApplication.shared
        let icon = BuiltinRoleAvatarCatalog.reference(for: BuiltinRoleAvatarCatalog.corptieIconID)
        let appIcon = try #require(CorptieBrandAssets.appIcon)
        let loadedIcon = await AvatarImageSupport.displayImage(at: icon)
        #expect(loadedIcon === appIcon)
        var pixels = Set<Data>()
        for id in BuiltinRoleAvatarCatalog.ids {
            let reference = BuiltinRoleAvatarCatalog.reference(for: id)
            let firstLoad = await AvatarImageSupport.displayImage(at: reference)
            let secondLoad = await AvatarImageSupport.displayImage(at: reference)
            let first = try #require(firstLoad)
            let second = try #require(secondLoad)
            #expect(first === second)
            #expect(first.size == CGSize(width: 128, height: 128))
            let rep = try #require(first.representations.first as? NSBitmapImageRep)
            #expect(rep.pixelsWide == 256 && rep.pixelsHigh == 256)
            pixels.insert(try #require(rep.representation(using: .png, properties: [:])))
        }
        #expect(pixels.count == 6)
        for index in 1...16 {
            let legacy = BuiltinRoleAvatarCatalog.prefix + String(format: "robot-%02d", index)
            let canonicalID = try #require(BuiltinRoleAvatarCatalog.id(from: legacy))
            let canonical = BuiltinRoleAvatarCatalog.reference(for: canonicalID)
            let legacyImage = await AvatarImageSupport.displayImage(at: legacy)
            let canonicalImage = await AvatarImageSupport.displayImage(at: canonical)
            #expect(legacyImage === canonicalImage)
        }
        #expect(BuiltinRoleAvatarCatalog.id(from: BuiltinRoleAvatarCatalog.prefix + "robot-17") == nil)
    }

    @Test func customAvatarSharesPixelsAndRefreshesOnReplacement() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".png")
        defer { try? FileManager.default.removeItem(at: url) }
        func write(_ width: Int) throws {
            let image = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: 32,
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
            let data = try #require(image.representation(using: .png, properties: [:]))
            try data.write(to: url, options: .atomic)
        }
        try write(512)
        let first = await AvatarImageSupport.displayImage(at: url.path)
        let second = await AvatarImageSupport.displayImage(at: url.path)
        let original = try #require(first)
        #expect(original === second)
        #expect(original.size.width == 128)
        try write(32)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 10)],
                                              ofItemAtPath: url.path)
        let replacement = await AvatarImageSupport.displayImage(at: url.path)
        let changed = try #require(replacement)
        #expect(changed !== original)
        #expect(changed.size.width == changed.size.height)
        try FileManager.default.removeItem(at: url)
        let removed = await AvatarImageSupport.displayImage(at: url.path)
        #expect(removed == nil)
    }

    @Test func nativePickerFitsACompactPopover() {
        let host = NSHostingView(rootView: RoleAvatarPicker(selectedPath: BuiltinRoleAvatarCatalog.prefix + "robot-01",
                                                          select: { _ in }, upload: {}))
        #expect(host.fittingSize.width <= 260)
        #expect(host.fittingSize.height < 320)
    }
}
