import XCTest
import UIKit
import Vision

/// Actual touch against local product-card fixtures. No account or sends.
final class StandardTimelineFixtureTests: XCTestCase {
    @MainActor private func openDeviceFilter(scenario: String = "connected") throws -> XCUIApplication {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["CORPTIE_STANDARD_TIMELINE_FIXTURE"] = "1"
        app.launchEnvironment["CORPTIE_DEVICE_FILTER_FIXTURE"] = scenario
        app.launchArguments += ["-AppleLanguages", "(zh-Hans)"]
        app.launch()
        let selector = app.buttons["fixture-device-filter"]
        XCTAssertTrue(selector.waitForExistence(timeout: 10))
        selector.tap()
        XCTAssertTrue(app.staticTexts["筛选设备"].waitForExistence(timeout: 3))
        return app
    }

    @MainActor func testPhoneDeviceFilterSelectionSearchAndDismissal() throws {
        let app = try openDeviceFilter()
        let host = app.buttons["device-filter-row-host"]
        let build = app.buttons["device-filter-row-build"]
        let only = app.buttons["device-filter-only-build"]
        let done = app.buttons["完成"]
        let search = app.textFields["device-filter-search"]
        XCTAssertTrue(build.waitForExistence(timeout: 3))
        XCTAssertTrue(host.isSelected && build.isSelected && only.isHittable)
        XCTAssertTrue(build.label.contains("Studio Mac mini"))
        XCTAssertTrue(app.staticTexts["已选全部 2 台"].exists)
        XCTAssertLessThanOrEqual(host.frame.maxY, build.frame.minY)
        XCTAssertLessThan(app.windows.firstMatch.frame.maxY - build.frame.maxY, 110)
        for item in [only, done, search, app.buttons["设备管理"]] {
            XCTAssertGreaterThanOrEqual(item.frame.height, 44)
        }

        search.tap()
        search.typeText("build")
        XCTAssertTrue(host.waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["匹配 1 台 · 已选 2 / 2 台"].exists)
        build.tap()
        XCTAssertFalse(build.isSelected)
        app.buttons["清除搜索"].tap()
        XCTAssertTrue(host.waitForExistence(timeout: 3))
        XCTAssertTrue(host.isSelected)
        only.tap()
        XCTAssertFalse(host.isSelected || only.exists)
        XCTAssertTrue(build.isSelected)
        build.tap()
        XCTAssertTrue(app.staticTexts["至少保留一台设备"].waitForExistence(timeout: 2))
        XCTAssertFalse(host.isSelected)
        done.tap()
        XCTAssertTrue(done.waitForNonExistence(timeout: 3))
        app.buttons["fixture-device-filter"].tap()
        XCTAssertTrue(app.staticTexts["已选 1 / 2 台"].waitForExistence(timeout: 3))
        app.buttons["全选"].tap()
        XCTAssertTrue(host.isSelected && build.isSelected)
        app.buttons["设备管理"].tap()
        XCTAssertTrue(app.staticTexts["已打开设备管理"].waitForExistence(timeout: 3))
        XCTAssertFalse(search.exists)
    }

    @MainActor func testPhoneDeviceFilterRetryAndEmptySearchKeepScope() throws {
        let app = try openDeviceFilter(scenario: "retry")
        let retry = app.buttons["device-retry-build"]
        XCTAssertTrue(retry.waitForExistence(timeout: 3))
        retry.tap()
        XCTAssertTrue(retry.waitForNonExistence(timeout: 3))
        let search = app.textFields["device-filter-search"]
        search.tap()
        search.typeText("missing")
        XCTAssertTrue(app.staticTexts["没有匹配的设备"].waitForExistence(timeout: 3))
        app.buttons["清除搜索"].tap()
        XCTAssertTrue(app.staticTexts["已选全部 2 台"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["device-filter-row-build"].isSelected)
    }

    @MainActor private func open(longReply: Bool = false) throws -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["CORPTIE_STANDARD_TIMELINE_FIXTURE"] = "1"
        if longReply { app.launchEnvironment["CORPTIE_LONG_REPLY_FIXTURE"] = "1" }
        app.launch()
        let open = app.buttons["standard-fixture-open"]
        XCTAssertTrue(open.waitForExistence(timeout: 10)); open.tap()
        XCTAssertTrue(app.collectionViews["conversation-timeline"].waitForExistence(timeout: 10))
        return app
    }
    @MainActor private func assertDocked(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let tail = app.otherElements["conversation-latest-entry"].firstMatch
        let composer = app.otherElements["conversation-composer"].firstMatch
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            tail.exists && composer.exists && abs(composer.frame.minY - tail.frame.maxY - 8) < 3
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 5), .completed, file: file, line: line)
        XCTAssertFalse(app.buttons["conversation-jump-to-latest"].exists, file: file, line: line)
    }
    @MainActor func testSmallDragsKeepTheSameMarkdownCardUnderTheFinger() throws {
        let app = try open()
        assertDocked(app)
        let timeline = app.collectionViews["conversation-timeline"]
        let card = app.otherElements["conversation-latest-entry"].firstMatch
        let start = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.48))
        let distance: CGFloat = 48
        // Hold at the destination to remove release velocity from the result.
        for _ in 0..<3 {
            let y = card.frame.minY
            start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: distance)),
                        withVelocity: .slow, thenHoldForDuration: 0.35)
            XCTAssertTrue(card.exists)
            XCTAssertEqual(card.frame.minY - y, distance, accuracy: 20)
        }
        app.buttons["conversation-jump-to-latest"].tap()
        assertDocked(app)
    }

    @MainActor func testRealFingerHistoryFlickAndSingleJump() throws {
        let app = try open(); assertDocked(app)
        let timeline = app.collectionViews["conversation-timeline"]
        for _ in 0..<3 {
            timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
                .press(forDuration: 0.01, thenDragTo: timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)),
                    withVelocity: .fast, thenHoldForDuration: 0)
            let jump = app.buttons["conversation-jump-to-latest"]
            XCTAssertTrue(jump.waitForExistence(timeout: 3)); jump.tap(); assertDocked(app)
        }
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = "standard-real-touch-latest"; image.lifetime = .keepAlways; add(image)
    }
    @MainActor func testSendingWhileKeyboardOpenKeepsMessageAboveQuickReplies() throws {
        let app = try open()
        assertDocked(app)
        let editor = app.textViews["conversation-composer-input"].firstMatch
        for index in 0..<3 {
            editor.tap()
            editor.typeText("Long message for local send validation with enough text to expand the input to multiple lines.")
            app.buttons["standard-fixture-send"].tap()
            XCTAssertTrue(app.descendants(matching: .any)["message-card-standard:\(180 + index)"].firstMatch.waitForExistence(timeout: 5))
            assertDocked(app)
            let tail = app.otherElements["conversation-latest-entry"].firstMatch
            let quick = app.scrollViews["conversation-quick-messages"].firstMatch
            XCTAssertTrue(quick.exists)
            XCTAssertLessThanOrEqual(tail.frame.maxY, quick.frame.minY)
        }
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = "sent-message-above-quick-replies"; image.lifetime = .keepAlways; add(image)
    }
    @MainActor func testActualMarkdownBackgroundGapsAfterRealDragging() throws {
        let app = try open(); let timeline = app.collectionViews["conversation-timeline"]
        var checked = 0
        for _ in 0..<8 {
            timeline.swipeDown(velocity: .slow)
            let cards = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "message-card-standard:"))
                .allElementsBoundByIndex.filter { $0.frame.intersects(timeline.frame) }.sorted { $0.frame.minY < $1.frame.minY }
            for (a, b) in zip(cards, cards.dropFirst()) {
                guard let first = Int(a.identifier.split(separator: ":").last!),
                      let second = Int(b.identifier.split(separator: ":").last!),
                      second == first + 1, first % 4 != 0, second % 4 != 0 else { continue }
                checked += 1
                XCTAssertEqual(b.frame.minY - a.frame.maxY, 12, accuracy: 2,
                    "Measure card backgrounds, not enclosing cell frames")
            }
        }
        XCTAssertGreaterThan(checked, 0, "Actual card measurement must not silently skip")
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = "standard-real-touch-history"; image.lifetime = .keepAlways; add(image)
    }
    @MainActor func testKeyboardCyclesKeepActualLatestDocked() throws {
        let app = try open()
        let composer = app.otherElements["conversation-composer"].firstMatch
        let restingY = composer.frame.minY
        for _ in 0..<3 {
            let editor = app.textViews["conversation-composer-input"].firstMatch
            XCTAssertTrue(editor.waitForExistence(timeout: 5)); editor.tap()
            // The current device exposes its keyboard as inputView, not AXKeyboard.
            let raised = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                composer.frame.minY < restingY - 100
            }, object: app)
            XCTAssertEqual(XCTWaiter.wait(for: [raised], timeout: 5), .completed)
            assertDocked(app)
            app.collectionViews["conversation-timeline"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
            let hidden = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
                abs(composer.frame.minY - restingY) < 3
            }, object: app)
            XCTAssertEqual(XCTWaiter.wait(for: [hidden], timeout: 5), .completed); assertDocked(app)
        }
    }
    @MainActor func testManualReturnToBottomThenKeyboardKeepsLatestDocked() throws {
        let app = try open()
        let timeline = app.collectionViews["conversation-timeline"]
        assertDocked(app)
        timeline.swipeDown(velocity: .slow)
        timeline.swipeUp(velocity: .fast)
        timeline.swipeUp(velocity: .fast)
        assertDocked(app)
        let composer = app.otherElements["conversation-composer"].firstMatch
        let restingY = composer.frame.minY
        app.textViews["conversation-composer-input"].firstMatch.tap()
        let raised = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            composer.frame.minY < restingY - 100
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [raised], timeout: 5), .completed)
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "manual-bottom-keyboard"; screenshot.lifetime = .keepAlways; add(screenshot)
        assertDocked(app)
    }
    @MainActor func testPhoneInteractiveReturnCancelsThenCompletesOnTheSameConversation() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        let app = try open()
        let timeline = app.collectionViews["conversation-timeline"].firstMatch
        let root = app.buttons["standard-fixture-open"]
        let title = app.buttons["conversation-open-detail"]
        XCTAssertTrue(title.isHittable)
        XCTAssertFalse(root.exists)
        let start = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.20, dy: 0.4))
        // More than the legacy page-swipe threshold but short of half a
        // screen. Pause before releasing to remove forward velocity.
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 80, dy: 0)),
                    withVelocity: .slow, thenHoldForDuration: 0.5)
        XCTAssertTrue(title.isHittable)
        XCTAssertFalse(root.exists)
        assertDocked(app)
        start.press(forDuration: 0.05,
                    thenDragTo: timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.90, dy: 0.4)),
                    withVelocity: .slow, thenHoldForDuration: 0.2)
        XCTAssertTrue(root.waitForExistence(timeout: 5))
        XCTAssertFalse(timeline.exists)
        root.tap()
        XCTAssertTrue(timeline.waitForExistence(timeout: 5))
        XCTAssertTrue(title.isHittable)
        assertDocked(app)
    }

    @MainActor func testPhoneConversationNavigationPerformance() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        let app = try open()
        let options = XCTMeasureOptions()
        options.iterationCount = 3
        measure(metrics: [XCTOSSignpostMetric.navigationTransitionMetric, XCTMemoryMetric(application: app)],
                options: options) {
            app.navigationBars.firstMatch.buttons.firstMatch.tap()
            app.buttons["standard-fixture-open"].tap()
            XCTAssertTrue(app.collectionViews["conversation-timeline"].waitForExistence(timeout: 5))
        }
    }

    @MainActor func testHistoryBookmarkSurvivesReopeningFixture() throws {
        let app = try open(); let timeline = app.collectionViews["conversation-timeline"]
        timeline.swipeDown(); timeline.swipeDown()
        let rows = app.otherElements.matching(NSPredicate(format: "identifier BEGINSWITH %@", "conversation-entry-message:standard:"))
        let anchor = try XCTUnwrap(rows.allElementsBoundByIndex.first {
            $0.frame.minY > timeline.frame.minY + 110 && $0.frame.minY < timeline.frame.maxY - 200
        })
        let id = anchor.identifier, y = anchor.frame.minY
        if UIDevice.current.userInterfaceIdiom == .phone {
            app.navigationBars.firstMatch.buttons.firstMatch.tap()
        } else {
            app.buttons["conversation-back"].tap()
        }
        app.buttons["standard-fixture-open"].tap()
        let restored = app.otherElements[id].firstMatch
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            restored.exists && abs(restored.frame.minY - y) < 8
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 8), .completed)
        XCTAssertTrue(app.buttons["conversation-jump-to-latest"].exists)
    }
    @MainActor func testNewReplyFollowsOnlyWhenReadingLatest() throws {
        let app = try open(); assertDocked(app)
        app.buttons["standard-fixture-append"].tap(); assertDocked(app)
        app.collectionViews["conversation-timeline"].swipeDown()
        XCTAssertTrue(app.buttons["conversation-jump-to-latest"].waitForExistence(timeout: 3))
        app.buttons["standard-fixture-append"].tap()
        XCTAssertTrue(app.buttons["conversation-jump-to-latest"].exists)
        app.buttons["conversation-jump-to-latest"].tap(); assertDocked(app)
    }
    @MainActor func testDraggingWhileReplyStreamsKeepsHistoryPosition() throws {
        let app = try open()
        app.buttons["standard-fixture-stream"].tap()
        let timeline = app.collectionViews["conversation-timeline"]
        let start = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.32))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 140)),
                    withVelocity: .slow, thenHoldForDuration: 0.25)
        let jump = app.buttons["conversation-jump-to-latest"]
        XCTAssertTrue(jump.waitForExistence(timeout: 3))
        let rows = app.otherElements.matching(NSPredicate(format: "identifier BEGINSWITH %@", "conversation-entry-message:standard:"))
        let row = try XCTUnwrap(rows.allElementsBoundByIndex.first { $0.frame.intersects(timeline.frame) })
        let id = row.identifier, y = row.frame.minY
        Thread.sleep(forTimeInterval: 1.3)
        XCTAssertTrue(jump.exists)
        let settled = app.otherElements[id].firstMatch
        XCTAssertTrue(settled.exists)
        XCTAssertEqual(settled.frame.minY, y, accuracy: 3)
    }
    // Accessibility exposes the whole attributed string even when the last
    // line is clipped. Read only the visible, synthetic fixture on screen.
    @MainActor private func visibleLines() throws -> [(text: String, frame: CGRect)] {
        let image = XCUIScreen.main.screenshot().image
        let recognition = VNRecognizeTextRequest()
        recognition.recognitionLanguages = ["en-US"]
        recognition.usesLanguageCorrection = false
        let cg = try XCTUnwrap(image.cgImage)
        try VNImageRequestHandler(cgImage: cg, options: [:]).perform([recognition])
        return (recognition.results ?? []).compactMap { observation in
            guard let value = observation.topCandidates(1).first else { return nil }
            let box = observation.boundingBox
            return (value.string, CGRect(x: box.minX * image.size.width,
                y: (1 - box.maxY) * image.size.height, width: box.width * image.size.width,
                height: box.height * image.size.height))
        }
    }

    @MainActor func testReadingInsideStreamingReplyStaysStill() throws {
        let app = try open(longReply: true)
        let start = Date()
        app.buttons["standard-fixture-stream"].tap()
        let timeline = app.collectionViews["conversation-timeline"]
        let latest = app.otherElements["conversation-latest-entry"].firstMatch
        let tall = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            latest.exists && latest.frame.height > timeline.frame.height * 3
        }, object: app)
        XCTAssertEqual(XCTWaiter.wait(for: [tall], timeout: 6), .completed)
        let from = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.44, dy: 0.24))
        let to = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.44, dy: 0.67))
        for _ in 0..<3 {
            from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0.25)
        }
        let jump = app.buttons["conversation-jump-to-latest"]
        XCTAssertTrue(jump.waitForExistence(timeout: 3))
        let top = timeline.frame.minY + 100
        let bottom = app.otherElements["conversation-composer"].firstMatch.frame.minY - 55
        let anchor = try XCTUnwrap(visibleLines().first {
            $0.text.hasPrefix("Reading section ") && $0.frame.minY > top && $0.frame.maxY < bottom
        })
        var worst: CGFloat = 0
        repeat {
            Thread.sleep(forTimeInterval: 0.45)
            let line = try XCTUnwrap(visibleLines().first { $0.text == anchor.text })
            worst = max(worst, abs(line.frame.minY - anchor.frame.minY))
            XCTAssertTrue(jump.exists)
        } while Date().timeIntervalSince(start) < 33
        XCTAssertLessThanOrEqual(worst, 1)
        jump.tap()
        try assertFinalLine(app)
    }

    @MainActor private func assertFinalLine(_ app: XCUIApplication) throws {
        let deadline = Date().addingTimeInterval(10)
        repeat {
            if let last = try visibleLines().first(where: { $0.text == "Complete final line" }) {
                let composer = app.otherElements["conversation-composer"].firstMatch
                XCTAssertLessThan(last.frame.maxY, composer.frame.minY)
                XCTAssertFalse(app.buttons["conversation-jump-to-latest"].exists)
                return
            }
            Thread.sleep(forTimeInterval: 0.3)
        } while Date() < deadline
        XCTFail("The complete rendered last line must be visible above the composer")
    }

    @MainActor func testReturnToLatestShowsFullLastLine() throws {
        let app = try open(longReply: true)
        app.buttons["standard-fixture-stream"].tap()
        let timeline = app.collectionViews["conversation-timeline"]
        Thread.sleep(forTimeInterval: 2)
        timeline.swipeDown()
        let jump = app.buttons["conversation-jump-to-latest"]
        XCTAssertTrue(jump.waitForExistence(timeout: 3))
        jump.tap()
        XCTAssertTrue(jump.waitForNonExistence(timeout: 4))
        Thread.sleep(forTimeInterval: 28)
        try assertFinalLine(app)
        let start = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.43, dy: 0.4))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 150)),
                    withVelocity: .slow, thenHoldForDuration: 0.3)
        XCTAssertTrue(jump.waitForExistence(timeout: 3))
        timeline.swipeUp()
        try assertFinalLine(app)
    }

    @MainActor func testStreamingReplyAndLocalImageProcessCards() throws {
        let app = try open()
        app.buttons["standard-fixture-stream"].tap()
        Thread.sleep(forTimeInterval: 2)
        assertDocked(app)
        app.buttons["standard-fixture-rich"].tap()
        // Attachment bytes are supplied locally; the real thumbnail and process
        // presentation are still exercised, without network or execution.
        assertDocked(app)
        app.collectionViews["conversation-timeline"].swipeDown(velocity: .slow)
        XCTAssertTrue(app.buttons["conversation-jump-to-latest"].waitForExistence(timeout: 3))
        app.buttons["conversation-jump-to-latest"].tap(); assertDocked(app)
    }
    @MainActor func testScrollPerformanceOfComplexLocalCards() throws {
        let app = try open(); let timeline = app.collectionViews["conversation-timeline"]
        let options = XCTMeasureOptions(); options.iterationCount = 3
        measure(metrics: [XCTClockMetric(), XCTOSSignpostMetric.scrollDecelerationMetric], options: options) {
            timeline.swipeDown(velocity: .fast); timeline.swipeUp(velocity: .fast)
        }
    }
    @MainActor func testStatusLightsScrollAndLayout() throws {
        let app = XCUIApplication()
        app.launchEnvironment["CORPTIE_STANDARD_TIMELINE_FIXTURE"] = "1"
        app.launchEnvironment["CORPTIE_STATUS_LIGHT_FIXTURE"] = "1"
        app.launch()
        XCTAssertTrue(app.buttons["standard-fixture-open"].waitForExistence(timeout: 10))
        app.buttons["standard-fixture-open"].tap()
        assertDocked(app)
        XCTAssertFalse(app.buttons["message-processing-state"].exists)
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = "message-status-lights"; image.lifetime = .keepAlways; add(image)
        let timeline = app.collectionViews["conversation-timeline"]
        let options = XCTMeasureOptions(); options.iterationCount = 3
        measure(metrics: [XCTClockMetric(), XCTOSSignpostMetric.scrollDecelerationMetric], options: options) {
            timeline.swipeDown(velocity: .fast); timeline.swipeUp(velocity: .fast)
        }
    }
}

extension StandardTimelineFixtureTests {
    @MainActor func testBothAttachmentSourcesOpenTheirSystemPickerAndCancel() {
        continueAfterFailure = false
        for scene in ["chat", "task", "session"] {
            let app = XCUIApplication()
            app.launchEnvironment["CORPTIE_STANDARD_TIMELINE_FIXTURE"] = "1"
            if scene == "session" {
                app.launchEnvironment["CORPTIE_REASONING_FIXTURE"] = "1"
            } else {
                app.launchEnvironment["CORPTIE_CREATION_FIXTURE"] = scene
            }
            app.launch()
            let all = app.descendants(matching: .any)
            let plus = all[scene == "session" ? "composer.more-actions" : "creation-composer.more-actions"].firstMatch
            for photos in [true, false] {
                XCTAssertTrue(plus.waitForExistence(timeout: 10))
                plus.tap()
                let action = all[photos ? "composer.choose-photos" : "composer.choose-files"].firstMatch
                XCTAssertTrue(action.waitForExistence(timeout: 3))
                action.tap()
                let labels = photos
                    ? ["Photos", "Albums", "Collections", "Library", "照片", "相簿", "精选集", "图库"]
                    : ["Browse", "Recents", "On My iPhone", "On My iPad", "浏览", "最近项目", "我的iPhone", "我的iPad"]
                let picker = all.matching(NSPredicate(format: "label IN %@", labels)).firstMatch
                XCTAssertTrue(picker.waitForExistence(timeout: 8), "Wrong system picker in \(scene)")
                let cancel = app.buttons.matching(NSPredicate(format: "label IN %@", ["Cancel", "取消", "Close", "关闭"])).firstMatch
                XCTAssertTrue(cancel.waitForExistence(timeout: 3))
                cancel.tap()
                XCTAssertTrue(picker.waitForNonExistence(timeout: 5))
                XCTAssertTrue(plus.isEnabled)
            }
            app.terminate()
        }
    }

    @MainActor private func launchComposerFixture() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["CORPTIE_STANDARD_TIMELINE_FIXTURE"] = "1"
        app.launchEnvironment["CORPTIE_REASONING_FIXTURE"] = "1"
        app.launch()
        return app
    }

    @MainActor func testComposerCardsStayNearBottomAndClearSearchKeyboard() {
        let app = launchComposerFixture()
        func assertBottomControl(_ control: XCUIElement, above edge: CGFloat) {
            XCTAssertTrue(control.waitForExistence(timeout: 5))
            XCTAssertTrue(control.isHittable)
            // Allow for the home indicator, card padding and the control's own inset.
            let gap = edge - control.frame.maxY
            XCTAssertTrue((10...80).contains(gap), "\(control.frame) relative to bottom edge \(edge)")
        }

        let quota = app.buttons["conversation-usage-quota"]
        XCTAssertTrue(quota.waitForExistence(timeout: 10))
        quota.tap()
        let overview = app.buttons["provider.quota.open"]
        assertBottomControl(overview, above: app.frame.maxY)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
        XCTAssertTrue(overview.waitForNonExistence(timeout: 3))

        app.buttons["conversation-composer-model"].tap()
        let slider = app.sliders["composer-reasoning-slider"]
        let confirm = app.buttons["model-picker-confirm"]
        XCTAssertTrue(slider.waitForExistence(timeout: 5))
        slider.adjust(toNormalizedSliderPosition: 0.4)
        assertBottomControl(confirm, above: app.frame.maxY)
        XCTAssertLessThan(slider.frame.maxY, confirm.frame.minY)
        app.textFields.firstMatch.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        assertBottomControl(confirm, above: keyboard.frame.minY)
        XCTAssertTrue(slider.isHittable)
    }

    @MainActor func testComposerReasoningFailureRetryAndReopen() throws {
        let app = launchComposerFixture()
        let open = app.buttons["conversation-composer-model"]
        let state = app.staticTexts["fixture-effort-state"]
        let provider = app.buttons["Fixture Provider"]
        let refresh = app.buttons["model-picker-refresh"]
        let confirm = app.buttons["model-picker-confirm"]
        let slider = app.sliders["composer-reasoning-slider"]
        let failure = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "配置更新尚未确认")).firstMatch

        func openCard(_ level: String, _ localized: String) {
            XCTAssertTrue(open.waitForExistence(timeout: 10))
            XCTAssertEqual(open.label, "Local model")
            open.tap()
            XCTAssertTrue(provider.waitForExistence(timeout: 5))
            XCTAssertTrue(provider.isSelected)
            XCTAssertTrue(slider.waitForExistence(timeout: 3))
            XCTAssertTrue([level, localized].contains(slider.value as? String ?? ""))
            XCTAssertFalse(confirm.isEnabled)
            let bounds = app.frame
            let controls = provider.frame.union(refresh.frame).union(slider.frame)
            XCTAssertLessThanOrEqual(controls.width, min(460, bounds.width - 24) + 1)
            XCTAssertLessThanOrEqual(controls.height, 494)
            XCTAssertTrue(bounds.contains(controls), "\(controls) in \(bounds)")
            for control in [provider, refresh, slider] {
                XCTAssertTrue(control.isHittable, control.label)
            }
            XCTAssertLessThanOrEqual(provider.frame.maxY, refresh.frame.minY)
            XCTAssertLessThanOrEqual(slider.frame.maxY, confirm.frame.minY)
        }
        func chooseHigh() {
            XCTAssertTrue(slider.isEnabled)
            // High is step two of the five intervals in the fixture.
            slider.adjust(toNormalizedSliderPosition: 0.4)
            XCTAssertTrue(refresh.isEnabled)
            XCTAssertTrue(["High", "高"].contains(slider.value as? String ?? ""))
            XCTAssertTrue(confirm.isEnabled)
            XCTAssertTrue(slider.isEnabled)
        }
        func dismissAndCheck(_ expected: String) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
            XCTAssertTrue(provider.waitForNonExistence(timeout: 3))
            XCTAssertTrue(state.waitForExistence(timeout: 3))
            // POST count / local service / session capabilities / composer configuration
            XCTAssertEqual(state.label, expected)
        }

        openCard("Low", "低")
        chooseHigh()
        dismissAndCheck("0/low/low/low")

        openCard("Low", "低")
        chooseHigh()
        confirm.tap()
        XCTAssertFalse(refresh.isEnabled, "The receipt must still be outstanding")
        XCTAssertFalse(confirm.isEnabled)
        XCTAssertTrue(failure.waitForExistence(timeout: 5))
        XCTAssertTrue(["High", "高"].contains(slider.value as? String ?? ""))
        XCTAssertTrue(slider.isHittable)
        dismissAndCheck("1/low/low/low")

        openCard("Low", "低")
        chooseHigh()
        confirm.tap()
        XCTAssertTrue(provider.waitForNonExistence(timeout: 5))
        XCTAssertFalse(failure.exists)
        XCTAssertTrue(state.waitForExistence(timeout: 3))
        XCTAssertEqual(state.label, "2/high/high/high")

        openCard("High", "高")
        // Collect semantic audit issues without suppressing the locked-session checks.
        continueAfterFailure = true
        XCTAssertNoThrow(try app.performAccessibilityAudit(for: [.sufficientElementDescription, .trait]))
        continueAfterFailure = false
        refresh.tap()
        let locked = app.staticTexts["会话配置已锁定，暂时无法切换推理强度。"]
        XCTAssertTrue(locked.waitForExistence(timeout: 3))
        XCTAssertTrue(app.frame.contains(locked.frame))
        XCTAssertFalse(slider.exists)
        dismissAndCheck("2/high/high/high")
    }

    @MainActor func testModelCardTouchScrollSelectionAndDismissal() throws {
        let app = XCUIApplication()
        app.launchEnvironment["CORPTIE_STANDARD_TIMELINE_FIXTURE"] = "1"
        app.launch()
        let open = app.buttons["fixture-model"]
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        open.tap()
        let first = app.buttons["Model 0"]
        XCTAssertTrue(first.waitForExistence(timeout: 3))
        XCTAssertTrue(first.isSelected)
        XCTAssertTrue(app.buttons["model-picker-refresh"].isHittable)
        XCTAssertTrue(app.frame.contains(first.frame))
        let list = app.scrollViews.containing(.button, identifier: "Model 0").firstMatch
        XCTAssertTrue(list.isHittable)
        let start = ContinuousClock.now
        list.swipeUp()
        XCTAssertFalse(first.exists && first.isHittable, "The swipe must move the first model out of view")
        let rows = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Model '"))
        let row = try XCTUnwrap(rows.allElementsBoundByIndex.first { $0.isHittable && $0.label != "Model 0" })
        print("500 models, swipe and accessible row lookup (includes XCTest overhead): \(start.duration(to: .now))")
        let selected = row.label
        row.tap()
        XCTAssertTrue(row.isSelected)
        app.buttons["model-picker-confirm"].tap()
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        XCTAssertEqual(open.label, selected)
        open.tap()
        XCTAssertTrue(app.buttons["model-picker-refresh"].waitForExistence(timeout: 3))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        XCTAssertEqual(open.label, selected)
    }

    @MainActor func testProviderPreviewSearchCancelAndConfirm() {
        let app = XCUIApplication()
        app.launchEnvironment["CORPTIE_STANDARD_TIMELINE_FIXTURE"] = "1"
        app.launch()
        let open = app.buttons["fixture-model"]
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        open.tap()
        let provider = app.buttons["OpenClacky"]
        XCTAssertTrue(provider.waitForExistence(timeout: 3))
        for name in ["Codex", "Claude Code", "OpenClacky", "Google Antigravity"] {
            XCTAssertTrue(app.buttons[name].isHittable)
        }
        provider.tap()
        let search = app.textFields.firstMatch
        search.tap()
        search.typeText("499")
        let row = app.buttons["Model 499"]
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.tap()
        app.buttons["model-picker-close"].tap()
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        XCTAssertEqual(open.value as? String, "codex")
        XCTAssertEqual(open.label, "Model 0")
        open.tap()
        provider.tap()
        let model = app.buttons["Model 1"]
        XCTAssertTrue(model.waitForExistence(timeout: 3))
        model.tap()
        app.sliders["composer-reasoning-slider"].adjust(toNormalizedSliderPosition: 1)
        app.switches["composer-fast-mode"].tap()
        app.buttons["model-picker-confirm"].tap()
        XCTAssertTrue(open.waitForExistence(timeout: 3))
        XCTAssertEqual(open.value as? String, "openclacky/max/priority")
        XCTAssertEqual(open.label, "Model 1")
    }
}
