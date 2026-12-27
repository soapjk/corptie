import Foundation
import SwiftUI
import Testing
import CorptieClientCore
@testable import CorptieConversation
#if os(macOS)
import AppKit
#endif

private actor DefaultsDevice {
    static let initial = Data(#"""
    {"schemaVersion":2,"serverId":"host","revision":"1","readOnly":false,
     "permissions":{"sandbox":"danger-full-access","approvalPolicy":"never"},
     "permissionOverrides":{},"defaultProviderId":"p",
     "value":{"providerId":"p","model":"gpt-6.3-astra","reasoningLevel":"max","scenes":{"childTask":{},"projectChat":{},"temporaryProcessing":{}}},
     "providers":[{"id":"p","name":"Primary","available":true,"supportsPermissions":true,
                   "supportsBackground":true,"supportsModels":true,"supportsReasoning":true,"supportsServiceTier":true},
                  {"id":"other","name":"Other","available":true,"supportsPermissions":false,
                   "supportsBackground":false,"supportsModels":false,"supportsReasoning":false}],"models":[]}
    """#.utf8)

    private var data = initial
    private(set) var writes = 0
    private(set) var reads = 0
    private var reject = false

    func conflict() { reject = true }

    func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let url = try #require(request.url)
        let ok = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
        if url.lastPathComponent == "engines" { return (Data(#"{"serverId":"host","engines":[]}"#.utf8), ok) }
        #expect(url.path == "/client/v1/provider-settings/task-creation")
        #expect(url.query == nil, "Opening the settings or scene editor must not start a model catalog request.")
        if request.httpMethod == "PUT" {
            writes += 1
            if reject {
                reject = false
                throw ClientServiceFailure(statusCode: 409, code: "SETTINGS_CHANGED")
            }
            var previous = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let body = try #require(request.httpBody)
            let fields = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
            #expect(fields["serverId"] as? String == "host")
            #expect(fields["revision"] as? String == previous["revision"] as? String)
            previous.merge(fields) { _, new in new }
            previous["revision"] = String(writes + 1)
            data = try JSONSerialization.data(withJSONObject: previous)
        } else {
            reads += 1
        }
        return (data, ok)
    }
}

@MainActor @Suite(.serialized)
struct PhoneCreationSettingsTests {
    private func page(_ device: DefaultsDevice) async throws -> ProviderSettingsState {
        let endpoint = try BackendEndpoint(URL(string: "https://fixture.example")!)
        let page = ProviderSettingsState()
        page.install([ProviderSettingsHost(id: "host", name: "Sample Mac", expectedServer: "host") {
            BackendTransport(endpoint: endpoint, data: { request in try await device.respond(request) },
                             bytes: { _ in throw CancellationError() })
        }])
        await page.load()
        let state = try #require(page.common)
        await state.load(.creation)
        return page
    }

    @Test func changingAnOrdinaryTaskPinsOtherScenesAndKeepsTierAndPermission() throws {
        let settings = try JSONDecoder().decode(TaskCreationSettings.self, from: DefaultsDevice.initial)
        let initial = CreationSettingsDraft(settings)
        var edit = CreationSceneEdit(.task, draft: initial)
        #expect(edit.proposal(in: settings) == nil)
        edit.selection = .init(providerId: "p", model: "next", reasoningLevel: "high", serviceTier: "priority")
        edit.inheritsPermission = false
        edit.choice = ComposerPermissionChoice.choices[1]
        let proposed = try #require(edit.proposal(in: settings))
        #expect(proposed.value[.task] == edit.selection)
        #expect(proposed.permissionOverrides == ["task": ComposerPermissionChoice.choices[1]])
        #expect(proposed.permissions == initial.permissions)
        for scene in SessionCreationScene.allCases where scene != .task {
            #expect(proposed.value[scene] == initial.value[scene])
        }
        edit.inheritsPermission = true
        #expect(edit.proposal(in: settings)?.permissionOverrides.isEmpty == true)
    }

    @Test func inheritanceAndUnsupportedPermissionsNeverCreateAnInvalidOverride() throws {
        let settings = try JSONDecoder().decode(TaskCreationSettings.self, from: DefaultsDevice.initial)
        var initial = CreationSettingsDraft(settings)
        initial.permissions = .init(sandbox: "workspace-write", approval: "ask-risky")
        var edit = CreationSceneEdit(.childTask, draft: initial)
        #expect(edit.inheritsPermission && edit.choice == nil)
        #expect(settings.allowsPermission(.childTask, selection: edit.selection))
        edit.inheritsPermission = false
        #expect(edit.proposal(in: settings) == nil)
        edit.choice = ComposerPermissionChoice.choices[0]
        #expect(edit.proposal(in: settings)?.permissionOverrides["childTask"] == edit.choice)
        edit.selection = .init(providerId: "other")
        #expect(!settings.allowsPermission(.childTask, selection: edit.selection))
        #expect(edit.proposal(in: settings) == nil)
        edit.inheritsPermission = true
        #expect(edit.proposal(in: settings)?.value[.childTask] == edit.selection)
        #expect(!settings.allowsPermission(.chat, selection: .init(providerId: "missing")))

        var shadow = CreationSceneEdit(.shadow, draft: initial)
        #expect(!settings.allowsPermission(.shadow, selection: .init(providerId: "p")))
        shadow.selection = .init(providerId: "p", model: "specific")
        let result = try #require(shadow.proposal(in: settings))
        #expect(result.value[.shadow] == shadow.selection)
        #expect(result.permissionOverrides.isEmpty)
        var reset = CreationSceneEdit(.shadow, draft: result)
        reset.selection = .init()
        #expect(reset.proposal(in: settings)?.value[.shadow] == SessionModelSelection())
    }

    @Test func cancelConflictRetryAndRestoreOnlyPublishAcknowledgedValues() async throws {
        let device = DefaultsDevice()
        let page = try await page(device)
        let state = try #require(page.common)
        let settings = try #require(state.catalog)
        let initial = try #require(state.creation)
        var edit = CreationSceneEdit(.chat, draft: initial)
        edit.inheritsPermission = false
        edit.choice = ComposerPermissionChoice.choices[1]
        let proposal = try #require(edit.proposal(in: settings))
        #expect(!page.hasChanges && state.creation == initial)
        #expect(await device.writes == 0)
        await device.conflict()
        let accepted = await state.saveCreation(proposal)
        #expect(!accepted && state.creation == initial && !page.saving)
        #expect(state.notices[.creation] == "设备上的配置已变化，请重新载入。")
        #expect(edit.proposal(in: settings) == proposal)
        let retry = await state.saveCreation(proposal)
        #expect(retry && !page.hasChanges)
        let saved = try #require(state.creation)
        #expect(saved.permissionOverrides["chat"] == edit.choice)
        var restore = CreationSceneEdit(.chat, draft: saved)
        restore.inheritsPermission = true
        let reset = try #require(restore.proposal(in: settings))
        let restored = await state.saveCreation(reset)
        #expect(restored && state.creation?.permissionOverrides.isEmpty == true)
        let stale = await state.saveCreation(proposal)
        #expect(!stale)
        #expect(await device.writes == 3)
    }

    @Test func dismissedConflictCanReloadWithoutClaimingToKeepTheSceneDraft() async throws {
        let device = DefaultsDevice()
        let page = try await page(device)
        let state = try #require(page.common)
        let initial = try #require(state.creation)
        var proposal = initial
        proposal.value[.chat] = .init(providerId: "p", model: "new")
        await device.conflict()
        let saved = await state.saveCreation(proposal)
        #expect(!saved && !page.hasChanges && state.creation == initial)
        let notice = try #require(state.notices[.creation])
        #expect(!notice.contains("已保留修改"))
        #expect(ConversationStrings(locale: Locale(identifier: "en"))(notice) != notice)
        await state.load(.creation, discarding: true)
        #expect(state.notices[.creation] == nil && state.creation == initial)
        #expect(await device.reads == 2)
        #expect(await device.writes == 1)

        state.creation?.permissions = ComposerPermissionChoice.choices[0]
        await device.conflict()
        await state.save(.creation)
        #expect(page.hasChanges)
        #expect(state.notices[.creation]?.contains("已保留修改") == true)
    }

    @Test func pendingDeviceChangeAndRevokedConnectionBlockSceneWrites() async throws {
        let device = DefaultsDevice()
        let page = try await page(device)
        let state = try #require(page.common)
        let initial = try #require(state.creation)
        var proposal = initial
        proposal.value[.projectChat] = .init(providerId: "p", model: "other")
        state.creation?.permissions = ComposerPermissionChoice.choices[0]
        let pending = await state.saveCreation(proposal)
        #expect(!pending && page.hasChanges)
        state.creation = initial
        page.install([])
        let revoked = await state.saveCreation(proposal)
        #expect(!revoked && page.common == nil)
        #expect(await device.writes == 0)
    }

    @Test func readOnlyEmptyCatalogAndLocalization() throws {
        let raw = String(decoding: DefaultsDevice.initial, as: UTF8.self)
            .replacingOccurrences(of: #""readOnly":false"#, with: #""readOnly":true"#)
        let settings = try JSONDecoder().decode(TaskCreationSettings.self, from: Data(raw.utf8))
        var edit = CreationSceneEdit(.chat, draft: CreationSettingsDraft(settings))
        edit.selection = .init()
        #expect(edit.proposal(in: settings) == nil)
        #expect(settings.models.isEmpty)
        #expect(settings.title(for: settings.value[.chat], scene: .chat) == "gpt-6.3-astra")
        let en = ConversationStrings(locale: Locale(identifier: "en"))
        let zh = ConversationStrings(locale: Locale(identifier: "zh-Hans"))
        for scene in SessionCreationScene.allCases {
            #expect(en(scene.phoneTitle) != scene.phoneTitle)
            #expect(en(scene.title) != scene.title)
            #expect(zh(scene.phoneTitle) == scene.phoneTitle)
            #expect(zh(scene.phoneFallback) == (scene == .shadow ? "跟随主会话" : "默认引擎"))
        }
        let custom = ComposerPermissionChoice(sandbox: "read-only", approval: "ask-risky")
        #expect(custom.displayName(zh) == "只读 · 风险操作时询问")
        #expect(ComposerPermissionChoice.choices[2].displayName(en) == "Full Access")
    }

    #if os(macOS)
    @Test func editorKeepsModelLocalUntilTheSaveButtonIsPressed() async throws {
        _ = NSApplication.shared
        let device = DefaultsDevice()
        let page = try await page(device)
        let state = try #require(page.common)
        let settings = try #require(state.catalog)
        let initial = try #require(state.creation)
        var picker: Binding<SessionModelSelection>?
        let editor = PhoneSceneEditor(edit: CreationSceneEdit(.chat, draft: initial),
                                      settings: settings, state: state, enabled: true) { scene, binding, catalog in
            picker = binding
            return PhoneDefaultsModelRow(title: "Model", scene: scene, selection: binding.wrappedValue, settings: catalog)
        }
        let host = NSHostingView(rootView: editor.frame(width: 393, height: 410))
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 393, height: 410),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        let selection = try #require(picker)
        let newModel = SessionModelSelection(providerId: "p", model: "next", reasoningLevel: "high")
        selection.wrappedValue = newModel
        try await Task.sleep(for: .milliseconds(75))
        host.layoutSubtreeIfNeeded()
        #expect(state.creation == initial)
        #expect(await device.writes == 0)
        let location = host.convert(NSPoint(x: host.bounds.midX, y: host.isFlipped ? host.bounds.height - 35 : 35), to: nil)
        for kind in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let click = try #require(NSEvent.mouseEvent(with: kind, location: location, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: 1, clickCount: 1, pressure: kind == .leftMouseDown ? 1 : 0))
            window.sendEvent(click)
        }
        for _ in 0..<30 where state.creation == initial {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(state.creation?.value[.chat] == newModel)
        #expect(state.creation?.value[.task] == initial.value[.task])
        #expect(await device.writes == 1)
    }

    @Test func sixPhoneRowsFitBothAppearancesAndDoNotMountAnyModelPicker() async throws {
        _ = NSApplication.shared
        let device = DefaultsDevice()
        let page = try await page(device)
        let state = try #require(page.common)
        let settings = try #require(state.catalog)
        let list = PhoneCreationSettings(state: state, selector: { _, _, _ in
            Issue.record("An unopened sheet shouldn't build a picker")
            return EmptyView()
        }) { EmptyView() }
        for scheme in [ColorScheme.light, .dark] {
            let host = NSHostingView(rootView: list.environment(\.colorScheme, scheme)
                .environment(\.locale, Locale(identifier: "zh-Hans")).frame(width: 361))
            let size = host.fittingSize
            #expect(size.height >= 7 * 59)
            #expect(size.height < 580)
            #expect(size.width <= 362)
            for width: CGFloat in [288, 361, 480] {
                let row = PhoneDefaultsModelRow(title: "Project discussion", scene: .projectChat,
                    selection: .init(providerId: "p", model: String(repeating: "very-long-model-name-", count: 10),
                                     reasoningLevel: "max", serviceTier: "priority"), settings: settings)
                let compact = NSHostingView(rootView: row.environment(\.colorScheme, scheme)
                    .dynamicTypeSize(.accessibility2).frame(width: width))
                #expect(compact.fittingSize.width <= width + 1)
                #expect(compact.fittingSize.height >= 59)
            }
        }
        #expect(await device.reads == 1)
        #expect(await device.writes == 0)
    }
    #endif
}
