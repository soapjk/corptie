import Foundation
import SwiftUI
import Testing
import UniformTypeIdentifiers
import CorptieClientCore
@testable import CorptieConversation
@testable import CorptieMobileState

@MainActor
struct PadComposerAttachmentTests {
    @MainActor private final class Draft {
        let importer = PadComposerAttachmentImporter()
        var images: [ClientDraftImage] = []
        var notices: [String] = []
        var activity: [Bool] = []
        var target = PadComposerAttachmentImporter.Target.creation(scope: "host", project: nil, revision: 0)
        var policy = PadAttachmentPolicy.creation

        var picker: PadComposerAttachmentPicker {
            .init(importer: importer,
                  images: Binding(get: { self.images }, set: { self.images = $0 }),
                  target: { self.target }, policy: { self.policy },
                  busy: { self.activity.append($0) }, report: { self.notices.append($0) })
        }
    }

    private let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yZpQAAAAASUVORK5CYII=")!

    @Test(arguments: ["chat", "task", "session"])
    func menuRoutesAreExclusiveAndDismissalCanPrecedeTheSelection(scene: String) async throws {
        let draft = Draft()
        if scene == "task" { draft.target = .creation(scope: "host", project: "p", revision: 1) }
        if scene == "session" {
            draft.target = .session(scope: "host", id: "s", logicalID: "logical:s", binding: "b")
            draft.policy = .init(images: true, audio: true)
        }
        let picker = draft.picker
        let photos = try #require(picker.menu.choosePhotos)
        #expect(picker.menu.takeScreenshot == nil)
        photos()
        #expect(picker.presented(.photos).wrappedValue)
        #expect(!picker.presented(.files).wrappedValue)
        picker.presented(.photos).wrappedValue = false
        picker.importPhotos([])
        #expect(draft.images.isEmpty && draft.notices.isEmpty)
        photos()
        picker.presented(.photos).wrappedValue = false
        picker.importPhotos([.data(png, name: "selected.png")])
        #expect(draft.importer.importing)
        #expect(!picker.menu.filesEnabled)
        await draft.importer.work?.value

        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID()).png")
        try png.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        picker.menu.chooseFiles()
        #expect(picker.presented(.files).wrappedValue)
        #expect(!picker.presented(.photos).wrappedValue)
        picker.presented(.files).wrappedValue = false
        picker.importFiles(.success([url]))
        await draft.importer.work?.value
        #expect(draft.images.map(\.fileName) == ["selected.png", url.lastPathComponent])
        #expect(draft.images.map(\.data) == [png, png])
        #expect(draft.activity == [true, false, true, false])
        #expect(draft.notices.isEmpty)
    }

    @Test func filesAndPhotoAvailabilityFollowTheActiveCapabilities() {
        let draft = Draft()
        #expect(draft.policy.fileTypes == [.image])
        for images in [false, true] {
            for audio in [false, true] {
                draft.policy = .init(images: images, audio: audio)
                let menu = draft.picker.menu
                #expect(menu.photosEnabled == images)
                #expect(menu.filesEnabled == (images || audio))
                #expect(draft.policy.fileTypes.contains(.image) == images)
                #expect(draft.policy.fileTypes.contains(.audio) == audio)
            }
        }
        draft.picker.menu.chooseFiles()
        draft.policy = .creation
        draft.picker.importFiles(.success([URL(fileURLWithPath: "/not-read.wav")]))
        #expect(draft.notices.count == 1)
        #expect(draft.activity.isEmpty)
    }

    @Test func attachmentLimitsIncludeAudioAndRespectSmallerHostLimits() throws {
        let policy = PadAttachmentPolicy.creation
        #expect(policy.remaining(images: 5, voices: 2) == 1)
        #expect(policy.remaining(images: 6, voices: 2) == 0)
        let image = ClientDraftImage(fileName: "a.png", data: png)
        let remaining = 20 * 1024 * 1024 - png.count
        #expect(policy.accepts([image], voices: 1, voiceBytes: remaining))
        #expect(!policy.accepts([image], voices: 1, voiceBytes: remaining + 1))
        let uploads = try JSONDecoder().decode(ClientSessionCapabilities.ImageUploads.self, from: Data(
            #"{"version":1,"maximumImages":2,"maximumBytes":1024,"chunkBytes":512,"maximumAgeSeconds":3600}"#.utf8))
        let restricted = PadAttachmentPolicy(images: true, audio: true, uploads: uploads)
        #expect(restricted.remaining(images: 1, voices: 1) == 0)
        #expect(!restricted.accepts([], voices: 1, voiceBytes: 1000, adding: image))
        let draft = Draft()
        draft.policy = restricted
        draft.images = [image]
        draft.picker.menu.chooseFiles()
        draft.picker.importFiles(.success([URL(fileURLWithPath: "/a.png"), URL(fileURLWithPath: "/b.png")]))
        #expect(draft.notices.first?.contains("1") == true)
        #expect(draft.activity.isEmpty)
        draft.images.append(image)
        #expect(!draft.picker.menu.filesEnabled && !draft.picker.menu.photosEnabled)
        draft.images.removeLast()
        #expect(draft.picker.menu.photosEnabled)
    }

    @Test func partialFailureKeepsValidItemsAndDropUsesTheSamePreparation() async {
        let draft = Draft()
        draft.picker.menu.choosePhotos?()
        draft.picker.importPhotos([.data(png, name: "first"), .data(Data(), name: "bad"), .data(png, name: "last")])
        #expect(!draft.picker.canAddImages)
        draft.picker.drop([png])
        await draft.importer.work?.value
        #expect(draft.images.map(\.fileName) == ["first", "last"])
        #expect(draft.notices.count == 1)
        #expect(draft.picker.canAddImages)
        draft.picker.drop([png])
        await draft.importer.work?.value
        #expect(draft.images.last?.data == png)
        #expect(draft.images.count == 3)
    }

    private nonisolated static func prepareOffMainThread(_ data: Data, index: Int) throws -> ClientDraftImage {
        #expect(!Thread.isMainThread)
        return try PadImagePreparation.prepare(data, fileName: "\(index).png")
    }

    @Test func aFullSelectionLoadsOffTheMainThreadAndReleasesItsWork() async {
        let draft = Draft()
        let bytes = png
        let items = (0..<8).map { index in
            PadComposerAttachmentImporter.Image {
                try Self.prepareOffMainThread(bytes, index: index)
            }
        }
        draft.picker.menu.choosePhotos?()
        draft.picker.importPhotos(items)
        await draft.importer.work?.value
        #expect(draft.images.map(\.fileName) == (0..<8).map { "\($0).png" })
        #expect(draft.importer.work == nil)
        #expect(!draft.picker.menu.photosEnabled)
    }

    @Test func replacedTargetsAndCancelledTasksCannotWriteOrReleaseANewerImport() async {
        let draft = Draft()
        let picker = draft.picker
        picker.menu.chooseFiles()
        draft.target = .session(scope: "host", id: "id", logicalID: "logical:id", binding: "other")
        picker.importFiles(.success([URL(fileURLWithPath: "/unused.png")]))
        #expect(!draft.importer.importing)
        picker.menu.choosePhotos?()
        picker.importPhotos([.data(png, name: "stale")])
        draft.target = .creation(scope: "host", project: "other", revision: 1)
        await draft.importer.work?.value
        #expect(draft.images.isEmpty && draft.notices.isEmpty)
        picker.menu.chooseFiles()
        draft.importer.cancel()
        picker.importFiles(.success([URL(fileURLWithPath: "/unused.png")]))
        #expect(!draft.importer.importing)
        picker.menu.choosePhotos?()
        picker.importPhotos([.data(png, name: "cancelled")])
        let old = draft.importer.work
        draft.importer.cancel()
        picker.menu.choosePhotos?()
        picker.importPhotos([.data(png, name: "active")])
        let current = draft.importer.work
        await old?.value
        await current?.value
        #expect(draft.images.map(\.fileName) == ["active"])
        #expect(draft.activity == [true, false, true, false, true, false])
        #expect(!draft.importer.importing && draft.notices.isEmpty)
    }

    @Test func commandKeepsDraftDuringImportAndAfterLosingImageSupport() async throws {
        let workspace = PadWorkspace()
        try workspace.installCommandSession()
        let connection = PadConnection()
        connection.connected = true
        workspace.drafts["session:a"] = "keep"
        workspace.draftImages["session:a"] = [.init(fileName: "image.png", data: png)]
        workspace.importingImagesForSession = "session:a"
        await workspace.command(connection)
        #expect(workspace.conversationNotice.isEmpty)
        workspace.importingImagesForSession = nil
        workspace.capabilities = try JSONDecoder().decode(ClientSessionCapabilities.self, from: Data(
            #"{"schemaVersion":1,"sessionId":"session:a","readMessages":true,"send":{"available":true},"stop":{"available":false},"sendImages":false}"#.utf8))
        await workspace.command(connection)
        #expect(workspace.conversationNotice.contains("不支持发送图片"))
        #expect(workspace.draftImages["session:a"]?.first?.data == png)
        #expect(workspace.drafts["session:a"] == "keep")
    }
}
