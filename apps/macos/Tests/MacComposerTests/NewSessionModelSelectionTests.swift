import XCTest
@testable import CorptieMac

final class NewSessionModelSelectionTests: XCTestCase {
    private let models = [
        CodexModel(
            id: "gpt-5.6-sol",
            name: "GPT-5.6",
            description: nil,
            defaultReasoningLevel: "low",
            reasoningLevels: ["low", "medium", "high", "xhigh"],
            serviceTiers: nil
        )
    ]

    func testCompletedSessionUsesItsOwnModelAcrossOrdinaryAndSuperModes() throws {
        var session = try JSONDecoder().decode(TaskSession.self, from: Data(#"{"id":"session:1","title":"Test","agent":"Fixture","status":"complete","progress":1,"summary":"","updatedAt":"2026-11-13","accent":"cyan","external":{"provider":"codex-app-server","currentModel":"other"},"capabilities":{"canSwitchReasoning":true}}"#.utf8))
        let model = CodexModel(id: "other", name: "Other", description: nil,
                               defaultReasoningLevel: "high", reasoningLevels: ["high"], serviceTiers: nil)
        for enabled in [false, true] {
            session.superAgentEnabled = enabled
            let id = try XCTUnwrap(session.external?.currentModel)
            XCTAssertTrue(SessionReasoningSelection.availableLevels(modelID: id, models: models,
                supportsSwitch: session.canSwitchReasoningNow).isEmpty)
            XCTAssertEqual(SessionReasoningSelection.availableLevels(modelID: id, models: models + [model],
                supportsSwitch: session.canSwitchReasoningNow), ["high"])
            XCTAssertEqual(SessionReasoningSelection.currentLevel(sessionLevel: nil,
                providerDefaultLevel: "medium", model: model), "high")
        }
    }

    func testSavedModelAndReasoningWinOverProviderDefaults() {
        XCTAssertEqual(
            NewSessionModelSelection.preferredModelId(
                savedModelId: "gpt-5.6-sol",
                providerDefaultModelId: "other-model",
                models: models
            ),
            "gpt-5.6-sol"
        )
        XCTAssertEqual(
            NewSessionModelSelection.preferredReasoningLevel(
                savedReasoningLevel: "xhigh",
                providerDefaultReasoningLevel: "high",
                model: models[0]
            ),
            "xhigh"
        )
    }

    func testProviderReasoningWinsOverModelMetadataDefaultWhenNoSavedDefaultExists() {
        XCTAssertEqual(
            NewSessionModelSelection.preferredReasoningLevel(
                savedReasoningLevel: nil,
                providerDefaultReasoningLevel: "xhigh",
                model: models[0]
            ),
            "xhigh"
        )
    }

    func testUnsupportedReasoningFallsBackToModelDefault() {
        XCTAssertEqual(
            NewSessionModelSelection.preferredReasoningLevel(
                savedReasoningLevel: "unsupported",
                providerDefaultReasoningLevel: nil,
                model: models[0]
            ),
            "low"
        )
    }

    func testComposerMenuExposesOnlyCurrentModelsReasoningLevelsAndSelectedSessionValue() {
        let other = CodexModel(
            id: "other", name: "Other", description: nil,
            defaultReasoningLevel: "medium", reasoningLevels: ["low", "medium"],
            serviceTiers: nil
        )

        XCTAssertEqual(
            SessionReasoningSelection.availableLevels(
                modelID: models[0].id,
                models: [other] + models,
                supportsSwitch: true
            ),
            ["low", "medium", "high", "xhigh"]
        )
        XCTAssertEqual(
            SessionReasoningSelection.currentLevel(
                sessionLevel: "xhigh",
                providerDefaultLevel: "medium",
                model: models[0]
            ),
            "xhigh"
        )
        XCTAssertTrue(SessionReasoningSelection.availableLevels(
            modelID: models[0].id,
            models: models,
            supportsSwitch: false
        ).isEmpty)
    }

    func testComposerConfigurationMenuDoesNotDependOnMessageSendAvailability() {
        XCTAssertTrue(SessionConfigurationMenuAvailability.isEnabled(
            canSwitchModel: false,
            canSwitchReasoning: true,
            isSwitchingModel: false,
            isSwitchingReasoning: false
        ))
        XCTAssertFalse(SessionConfigurationMenuAvailability.isEnabled(
            canSwitchModel: false,
            canSwitchReasoning: false,
            isSwitchingModel: false,
            isSwitchingReasoning: false
        ))
        XCTAssertFalse(SessionConfigurationMenuAvailability.isEnabled(
            canSwitchModel: true,
            canSwitchReasoning: true,
            isSwitchingModel: false,
            isSwitchingReasoning: true
        ))
    }
}
