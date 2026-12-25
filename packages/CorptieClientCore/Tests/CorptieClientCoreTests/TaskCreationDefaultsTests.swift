import Foundation
import Testing
@testable import CorptieClientCore

struct TaskCreationDefaultsTests {
    @Test func migratingSharedDefaultPreservesOtherScenesAndShadowInheritance() throws {
        let previous = SessionModelSelection(providerId: "original", model: "one", reasoningLevel: "low")
        var value = TaskCreationDefaults(providerId: "original", model: "one", reasoningLevel: "low")
        #expect(value[.shadow] == .init())
        value[.childTask] = .init(providerId: "child", model: "two", reasoningLevel: "high", serviceTier: "priority")
        value[.task] = .init(providerId: "ordinary", model: "three", serviceTier: "default")
        for scene in [SessionCreationScene.chat, .projectChat, .temporaryProcessing] {
            #expect(value[scene] == previous)
        }
        #expect(value[.shadow] == .init())
        #expect(value[.task].serviceTier == "default")
        #expect(value[.childTask].serviceTier == "priority")
        value[.chat] = .init()
        value[.shadow] = .init(providerId: "shadow")
        let data = try JSONEncoder().encode(value)
        let restored = try JSONDecoder().decode(TaskCreationDefaults.self, from: data)
        #expect(restored == value)
        #expect(restored[.chat].providerId == nil)
        #expect(restored[.shadow].providerId == "shadow")
        #expect(restored[.projectChat] == previous)
    }

    @Test func settingsDecodeProviderAdvertisedFastMode() throws {
        let data = Data(#"{"schemaVersion":2,"serverId":"device","revision":"revision","readOnly":false,"permissions":{"sandbox":"workspace-write","approvalPolicy":"on-request"},"permissionOverrides":{},"value":{},"providers":[{"id":"p","name":"P","available":true,"supportsPermissions":true,"supportsBackground":true,"supportsModels":true,"supportsReasoning":true,"supportsServiceTier":true}],"models":[{"id":"m","name":"M","reasoningLevels":["high"],"serviceTiers":[{"id":"priority","name":"Fast"}]}]}"#.utf8)
        let catalog = try JSONDecoder().decode(TaskCreationSettings.self, from: data)
        #expect(catalog.providers.first?.supportsServiceTier == true)
        #expect(ComposerServiceTier.fastID(catalog.models.first?.serviceTiers) == "priority")
    }

    @Test func settingsDecodeAndConfigurationRoundTrip() throws {
        let json = #"{"schemaVersion":2,"serverId":"device","revision":"revision","readOnly":false,"permissions":{"sandbox":"workspace-write","approvalPolicy":"on-request"},"permissionOverrides":{},"value":{"providerId":"provider:test","model":"test-model","reasoningLevel":"high"},"defaultProviderId":"provider:default","selectedProviderId":"provider:test","providers":[{"id":"provider:test","name":"Test","available":true,"supportsPermissions":true,"supportsBackground":true,"supportsModels":true,"supportsReasoning":true}],"models":[{"id":"test-model","name":"Test model","reasoningLevels":["low","high"],"defaultReasoningLevel":"low"}],"currentModel":"test-model","currentReasoningLevel":"low","modelError":null}"#
        let value = try JSONDecoder().decode(TaskCreationSettings.self, from: Data(json.utf8))
        #expect(value.schemaVersion == 2)
        #expect(value.providers[0].supportsReasoning)
        #expect(value.models[0].reasoningLevels == ["low", "high"])
        #expect(value.value == TaskCreationDefaults(providerId: "provider:test", model: "test-model", reasoningLevel: "high"))
        let roundTrip = try JSONDecoder().decode(TaskCreationDefaults.self, from: JSONEncoder().encode(value.value))
        #expect(roundTrip == value.value)
    }

    @Test func clearingOverridesUsesEmptyConfigurationNotClientLocalFallback() throws {
        let data = try JSONEncoder().encode(TaskCreationDefaults())
        let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: String])
        #expect(object.isEmpty)
    }
}
