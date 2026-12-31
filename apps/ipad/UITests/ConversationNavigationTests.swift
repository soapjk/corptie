import XCTest
import UIKit

final class ConversationNavigationTests: XCTestCase {
    @MainActor
    private func launchPairing(_ scenario: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["CORPTIE_NATIVE_LAYOUT_TESTS"] = "1"
        app.launchEnvironment["CORPTIE_PAIRING_UI_TEST"] = scenario
        app.launchArguments += ["-AppleLanguages", "(zh-Hans)"]
        app.launch()
        return app
    }

    @MainActor
    private func capturePairing(_ app: XCUIApplication, _ name: String) {
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = "pairing-" + name
        image.lifetime = .keepAlways
        add(image)
    }

    @MainActor
    func testPairingStartsWithChoiceAndKeepsLoginOptional() {
        let app = launchPairing("welcome")
        let login = app.buttons["pairing.login"]
        XCTAssertTrue(login.waitForExistence(timeout: 30))
        XCTAssertFalse(app.buttons["login.submit"].exists)
        let scan = app.buttons["pairing.scan"]
        XCTAssertTrue(scan.isHittable)
        XCTAssertGreaterThanOrEqual(scan.frame.height, 44)
        XCTAssertFalse(login.frame.intersects(scan.frame))
        capturePairing(app, "welcome")
        app.buttons["pairing.help"].tap()
        XCTAssertTrue(app.staticTexts["连接帮助"].waitForExistence(timeout: 5))
        app.buttons["pairing.close"].tap()
        app.buttons["pairing.manual"].tap()
        let submit = app.buttons["pairing.submit"]
        XCTAssertTrue(submit.waitForExistence(timeout: 5))
        XCTAssertFalse(submit.isEnabled)
        XCTAssertTrue(app.secureTextFields["配对密钥"].exists)
        XCTAssertTrue(app.buttons["pairing.rescan"].exists)
        capturePairing(app, "manual")
        app.buttons["pairing.close"].tap()
        login.tap()
        XCTAssertTrue(app.buttons["login.submit"].waitForExistence(timeout: 5))
        app.buttons["返回"].tap()
        XCTAssertTrue(login.waitForExistence(timeout: 5))
    }

    @MainActor
    func testPairingReconnectAndExactHostChoice() {
        let app = launchPairing("reconnect")
        let connect = app.buttons["pairing.connect"]
        XCTAssertTrue(connect.waitForExistence(timeout: 30))
        XCTAssertEqual(connect.label, "重新连接")
        capturePairing(app, "reconnect")
        let change = app.buttons["pairing.switch"]
        if UIDevice.current.userInterfaceIdiom == .phone {
            XCTAssertTrue(change.exists)
            change.tap()
        } else if change.exists {
            change.tap()
        }
        let first = app.buttons["pairing.cloud.3F2A91C8-07E3-47D5-A410-59C3DFA462DA"]
        let second = app.buttons["pairing.cloud.7D05BE46-AE76-49A9-8D76-FE86092AABCA"]
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertTrue(first.label.contains("3F2A91C8"))
        XCTAssertTrue(second.label.contains("7D05BE46"))
        XCTAssertFalse(first.frame.intersects(second.frame))
        if connect.exists {
            XCTAssertLessThan(second.frame.maxX, connect.frame.minX)
            second.tap()
            XCTAssertTrue(second.isSelected)
            XCTAssertEqual(connect.label, "连接主机")
        } else {
            second.tap()
            XCTAssertTrue(app.staticTexts["cloud-status"].waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["login.submit"].exists)
        }
        capturePairing(app, "hosts")
        app.buttons["pairing.account"].tap()
        XCTAssertTrue(app.buttons["account.devices.manage"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testPairingEmptyAccountStillOffersLocalPairing() {
        let app = launchPairing("empty")
        XCTAssertTrue(app.buttons["pairing.refresh"].waitForExistence(timeout: 30))
        XCTAssertTrue(app.buttons["pairing.manual"].exists)
        XCTAssertTrue(app.buttons["pairing.scan"].exists)
        XCTAssertFalse(app.buttons["login.submit"].exists)
        capturePairing(app, "empty")
    }

    @MainActor
    func testNativeLoginAndRecoveryNavigation() throws {
        let app = XCUIApplication()
        app.launchEnvironment["CORPTIE_NATIVE_LAYOUT_TESTS"] = "1"
        app.launchEnvironment["CORPTIE_LOGIN_UI_TEST"] = "1"
        app.launchArguments += ["-AppleLanguages", "(zh-Hans)"]
        app.launch()
        let submit = app.buttons["login.submit"]
        XCTAssertTrue(submit.waitForExistence(timeout: 30))
        XCTAssertGreaterThanOrEqual(submit.frame.height, 44)
        XCTAssertTrue(app.buttons["login.pair"].exists)
        XCTAssertTrue(app.secureTextFields["密码"].exists)
        app.buttons["显示密码"].tap()
        XCTAssertTrue(app.textFields["密码"].waitForExistence(timeout: 3))
        app.buttons["隐藏密码"].tap()
        app.buttons["忘记密码？"].tap()
        XCTAssertTrue(app.staticTexts["找回密码"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.secureTextFields["密码"].exists)
        submit.tap()
        XCTAssertTrue(app.staticTexts["login.error"].waitForExistence(timeout: 3))
        app.buttons["返回登录"].tap()
        app.buttons["创建账号"].tap()
        XCTAssertTrue(app.textFields["显示名"].waitForExistence(timeout: 3))
        app.buttons["返回"].tap()
        XCTAssertTrue(app.staticTexts["登录 Corptie"].exists)
    }

    @MainActor
    private func launchAccount(accessibilityText: Bool = false) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["CORPTIE_NATIVE_LAYOUT_TESTS"] = "1"
        app.launchEnvironment["CORPTIE_ACCOUNT_UI_TEST"] = "1"
        app.launchArguments += ["-AppleLanguages", "(zh-Hans)"]
        if accessibilityText {
            app.launchArguments += ["-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityLarge.rawValue]
        }
        app.launch()
        XCTAssertTrue(app.buttons["account.cloud.scope"].waitForExistence(timeout: 30))
        return app
    }

    @MainActor
    func testAccountDirectoryAndSecurityRows() throws {
        let app = launchAccount()
        func capture(_ name: String) {
            let attachment = XCTAttachment(screenshot: app.screenshot())
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
        }
        let scope = app.buttons["account.cloud.scope"]
        let password = app.buttons["account.password.recover"]
        XCTAssertEqual(scope.label, "云端资料保管范围")
        XCTAssertEqual(password.label, "重置登录密码")
        XCTAssertEqual(scope.frame.height, 52, accuracy: 1)
        XCTAssertEqual(password.frame.height, 52, accuracy: 1)
        XCTAssertEqual(password.frame.minY, scope.frame.maxY, accuracy: 1)
        let registered = app.descendants(matching: .any)["account.registered"].firstMatch
        XCTAssertTrue(registered.label.contains("注册时间"))
        XCTAssertFalse(app.staticTexts["当前连接 · 局域网"].exists)
        let rows = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "account.device."))
        XCTAssertEqual(rows.count, 3)
        XCTAssertTrue(rows.element(boundBy: 0).label.contains("本机"))
        let screen = app.windows.firstMatch.frame
        for (index, suffix) in [(1, "3F2A91C8"), (2, "7D05BE46")] {
            let row = rows.element(boundBy: index)
            XCTAssertTrue(row.label.contains(suffix))
            XCTAssertFalse(row.label.contains("Cloud"))
            if screen.height >= 852 {
                XCTAssertLessThanOrEqual(row.frame.maxY, screen.maxY - 80, "Reserve space for the shared bottom bar")
            }
        }
        capture("account")
        scope.coordinate(withNormalizedOffset: CGVector(dx: 0.2, dy: 0.5)).tap()
        let done = app.buttons["知道了"]
        XCTAssertTrue(done.waitForExistence(timeout: 5))
        done.tap()
        let manage = app.buttons["account.devices.manage"]
        if !manage.isHittable { app.swipeUp() }
        XCTAssertTrue(manage.isHittable)
        manage.tap()
        let name = app.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@", "Mac mini")).firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        let group = app.descendants(matching: .any).matching(
            NSPredicate(format: "label CONTAINS %@", "2 条同名登记")).firstMatch
        XCTAssertFalse(group.exists)
        let records = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "管理设备 Mac mini · "))
        XCTAssertTrue(records.firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(records.count, 2)
        XCTAssertFalse(app.buttons["管理设备 iPhone"].exists)
        capture("devices")
        app.swipeUp()
        app.swipeUp()
        app.swipeDown()
        capture("devices-scroll")
    }

    @MainActor
    func testAccountPullRefreshUpdatesProfileInPlace() {
        let app = launchAccount()
        XCTAssertTrue(app.staticTexts["林知夏"].exists)
        app.swipeDown()
        XCTAssertTrue(app.staticTexts["林知夏（已更新）"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.navigationBars["我的账号"].buttons["account.profile.edit"].isEnabled)
        XCTAssertTrue(app.buttons["account.cloud.scope"].isHittable)
    }

    @MainActor
    func testAccountToolbarEditPasswordAndSignOutCancellation() {
        let app = launchAccount()
        let edit = app.navigationBars["我的账号"].buttons["account.profile.edit"]
        XCTAssertTrue(edit.isHittable)
        XCTAssertEqual(app.buttons.matching(identifier: "account.profile.edit").count, 1)
        XCTAssertFalse(app.buttons["刷新资料"].exists)
        edit.tap()
        let name = app.textFields["account.profile.name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        XCTAssertEqual(name.value as? String, "林知夏")
        app.buttons["取消"].tap()
        XCTAssertTrue(name.waitForNonExistence(timeout: 5))
        app.buttons["account.password.recover"].tap()
        let email = app.textFields["邮箱"]
        XCTAssertTrue(email.waitForExistence(timeout: 5))
        XCTAssertEqual(email.value as? String, "zhixia.lin@example.test")
        XCTAssertFalse(app.secureTextFields["密码"].exists)
        app.buttons["返回"].tap()
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        let exit = app.buttons["account.signOut"]
        if !exit.isHittable { app.swipeUp() }
        XCTAssertTrue(exit.isHittable)
        exit.tap()
        let confirm = app.staticTexts["退出当前 Corptie 账号？"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        if app.buttons["取消"].exists {
            app.buttons["取消"].tap()
        } else {
            // A popover on iPad dismisses when tapping outside it.
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.15)).tap()
        }
        XCTAssertTrue(confirm.waitForNonExistence(timeout: 5))
        XCTAssertTrue(edit.isHittable)
    }

    @MainActor
    func testAccountAccessibilityTextKeepsActionsReachable() {
        let app = launchAccount(accessibilityText: true)
        let scope = app.buttons["account.cloud.scope"]
        let password = app.buttons["account.password.recover"]
        XCTAssertGreaterThan(scope.frame.height, 52)
        XCTAssertGreaterThanOrEqual(password.frame.minY, scope.frame.maxY - 1)
        let manage = app.buttons["account.devices.manage"]
        for _ in 0..<3 where !manage.isHittable { app.swipeUp() }
        XCTAssertTrue(manage.isHittable)
        XCTAssertGreaterThanOrEqual(manage.frame.height, 44)
        manage.tap()
        XCTAssertTrue(app.navigationBars["设备管理"].waitForExistence(timeout: 5))
    }

    @MainActor
    private func compactBack(in app: XCUIApplication) throws -> XCUIElement {
        if UIDevice.current.userInterfaceIdiom == .phone {
            let back = app.navigationBars.firstMatch.buttons.firstMatch
            XCTAssertTrue(back.waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["conversation-back"].exists, "The phone must have a single native back control")
            return back
        }
        let back = app.buttons["conversation-back"]
        guard back.waitForExistence(timeout: 3) else { throw XCTSkip("Requires compact layout") }
        return back
    }

    @MainActor
    func testPhoneAccountReturnsToWorkbenchAndSettingsHasItsOwnRoute() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        let app = XCUIApplication()
        app.launch()
        guard app.buttons["project-outline-create"].waitForExistence(timeout: 10) else {
            throw XCTSkip("Requires a paired workspace")
        }
        let account = app.buttons["workbench-account"]
        XCTAssertTrue(account.isHittable)
        XCTAssertGreaterThanOrEqual(account.frame.height, 44)
        XCTAssertFalse(account.label.isEmpty)
        XCTAssertFalse(account.label.hasPrefix("工作台，"))
        app.buttons["project-outline-search"].tap()
        let field = app.textFields["搜索项目和会话"]
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        field.typeText("meeting")
        account.tap()
        let title = app.navigationBars["我的账号"]
        XCTAssertTrue(title.waitForExistence(timeout: 3))
        title.buttons.firstMatch.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        XCTAssertEqual(field.value as? String, "meeting")
        app.buttons["关闭搜索"].tap()
        let settings = app.buttons["tab-5"]
        XCTAssertTrue(settings.waitForExistence(timeout: 3))
        settings.tap()
        let row = app.descendants(matching: .any)["settings.account"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.tap()
        XCTAssertTrue(title.waitForExistence(timeout: 3))
        title.buttons.firstMatch.tap()
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        XCTAssertTrue(app.descendants(matching: .any)["settings.tab.devices"].firstMatch.exists)
    }

    @MainActor
    func testPhoneDeviceButtonIsOutsideConfiguredTabsAndKeepsSelection() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        let app = XCUIApplication()
        app.launch()
        guard app.buttons["project-outline-create"].waitForExistence(timeout: 10) else {
            throw XCTSkip("Requires a paired workspace")
        }
        let bar = app.tabBars["phone-tab-bar"]
        let selector = app.descendants(matching: .any)["phone-device-selector"].firstMatch
        XCTAssertTrue(bar.waitForExistence(timeout: 3))
        XCTAssertTrue(selector.isHittable)
        XCTAssertTrue((2...5).contains(bar.buttons.count))
        XCTAssertLessThanOrEqual(bar.frame.maxX, selector.frame.minX)
        XCTAssertEqual(bar.frame.minY, selector.frame.minY, accuracy: 1)
        XCTAssertEqual(bar.frame.maxY, selector.frame.maxY, accuracy: 1)
        XCTAssertFalse(bar.descendants(matching: .any)["phone-device-selector"].firstMatch.exists)
        let outline = app.scrollViews["project-outline-scroll"]
        XCTAssertTrue(outline.waitForExistence(timeout: 3))
        XCTAssertGreaterThanOrEqual(outline.frame.maxY, max(bar.frame.maxY, selector.frame.maxY))
        let resume = app.buttons["project-outline-resume"]
        if resume.exists {
            XCTAssertTrue(resume.isHittable)
            XCTAssertLessThanOrEqual(resume.frame.maxY, min(bar.frame.minY, selector.frame.minY))
        }
        let workbench = bar.buttons["tab-0"]
        XCTAssertTrue(workbench.isSelected)
        selector.tap()
        XCTAssertTrue(workbench.isSelected)
    }

    @MainActor
    private func launchOutline(deviceRows: Bool = false, chatRows: Bool = false,
                               lostDeletion: Bool = false, notices: Bool = false,
                               emptyBots: Bool = false, serverID: String? = nil, workbench: Bool = false,
                               restoring: Bool = false, worktrees: Bool = false, feedback: String? = nil) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchEnvironment["CORPTIE_STANDARD_TIMELINE_FIXTURE"] = "1"
        app.launchEnvironment["CORPTIE_OUTLINE_FIXTURE"] = "1"
        if workbench || restoring { app.launchEnvironment["CORPTIE_OUTLINE_WORKBENCH"] = "1" }
        if restoring { app.launchEnvironment["CORPTIE_OUTLINE_RESTORE"] = "1" }
        if worktrees { app.launchEnvironment["CORPTIE_WORKTREE_FIXTURE"] = "1" }
        if let feedback { app.launchEnvironment["CORPTIE_OUTLINE_FEEDBACK"] = feedback }
        if deviceRows { app.launchEnvironment["CORPTIE_OUTLINE_DEVICE_ROWS"] = "1" }
        if chatRows { app.launchEnvironment["CORPTIE_OUTLINE_CHAT_ROWS"] = "1" }
        if emptyBots { app.launchEnvironment["CORPTIE_OUTLINE_EMPTY_BOTS"] = "1" }
        if let serverID { app.launchEnvironment["CORPTIE_OUTLINE_SERVER_ID"] = serverID }
        if lostDeletion { app.launchEnvironment["CORPTIE_OUTLINE_LOST_DELETE"] = "1" }
        if notices { app.launchEnvironment["CORPTIE_OUTLINE_NOTICES"] = "1" }
        app.launchArguments += ["-AppleLanguages", "(zh-Hans)", "-corptie.ipad.workbench.listWidth", "368"]
        app.launch()
        XCTAssertTrue(app.buttons["project-outline-create"].waitForExistence(timeout: 10))
        return app
    }

    @MainActor
    func testWorktreeProjectAndBranchSwitchingKeepsOneTabBarAndStableMergeAction() {
        let server = UUID().uuidString.lowercased()
        let app = launchOutline(serverID: server, workbench: true, worktrees: true)
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        let bar = app.tabBars[phone ? "phone-tab-bar" : "tablet-tab-bar"]
        bar.buttons["tab-2"].tap()
        let merge = app.buttons["worktree.integrate.preflight"]
        XCTAssertTrue(merge.waitForExistence(timeout: 8))
        let initial = merge.frame
        XCTAssertGreaterThanOrEqual(initial.height, 44)
        XCTAssertLessThanOrEqual(initial.maxY, bar.frame.minY + 1)
        let item = app.buttons["worktree.open.alpha-1"]
        XCTAssertTrue(item.waitForExistence(timeout: 4))
        item.swipeUp()
        XCTAssertTrue(merge.isHittable)
        XCTAssertEqual(merge.frame.midY, initial.midY, accuracy: 1)
        app.buttons["worktree.search.toggle"].tap()
        let search = app.textFields["worktree.search"]
        XCTAssertTrue(search.waitForExistence(timeout: 4))
        search.tap()
        search.typeText("alpha-01")
        XCTAssertTrue(item.waitForExistence(timeout: 4))
        item.tap()
        XCTAssertTrue(app.buttons["worktree.operation.alpha-1"].waitForExistence(timeout: 4))
        if phone {
            let change = app.buttons["worktree.switch"]
            XCTAssertTrue(change.isHittable)
            change.tap()
            let next = app.buttons["worktree.open.alpha-2"]
            XCTAssertTrue(next.waitForExistence(timeout: 3))
            next.tap()
            XCTAssertTrue(app.buttons["worktree.operation.alpha-2"].waitForExistence(timeout: 4))
        } else {
            XCTAssertTrue(merge.exists)
            XCTAssertLessThanOrEqual(merge.frame.maxX, app.buttons["worktree.operation.alpha-1"].frame.minX)
        }
        app.buttons["worktree.project"].tap()
        let project = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'worktree.project.' AND identifier ENDSWITH '.beta'")).firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 3))
        project.tap()
        XCTAssertTrue(app.buttons["worktree.open.beta-1"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["worktree.open.alpha-1"].exists)
        bar.buttons["tab-0"].tap()
        bar.buttons["tab-2"].tap()
        XCTAssertTrue(app.buttons["worktree.open.beta-1"].waitForExistence(timeout: 4))
        XCTAssertEqual(app.tabBars.matching(identifier: bar.identifier).count, 1)
        XCTAssertTrue(merge.isHittable)
    }

    @MainActor
    func testWorktreeReviewRequiresSelectionAndExplicitPrivateFileDecision() {
        let app = launchOutline(workbench: true, worktrees: true)
        app.buttons["tab-2"].tap()
        let merge = app.buttons["worktree.integrate.preflight"]
        XCTAssertTrue(merge.waitForExistence(timeout: 8))
        merge.tap()
        let toggle = app.buttons["worktree.sources.toggle"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        let review = app.buttons["worktree.branches.review-selection"]
        XCTAssertTrue(review.isEnabled)
        toggle.tap()
        XCTAssertFalse(review.isEnabled)
        app.buttons["worktree.source.alpha-01"].tap()
        XCTAssertTrue(review.isEnabled)
        review.tap()
        let confirm = app.buttons["worktree.plan.confirm"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        XCTAssertFalse(confirm.isEnabled)
        app.buttons["忽略"].tap()
        XCTAssertTrue(confirm.isEnabled)
        XCTAssertGreaterThanOrEqual(confirm.frame.height, 44)
        app.buttons["关闭"].firstMatch.tap()
        XCTAssertTrue(merge.waitForExistence(timeout: 4))
    }

    @MainActor
    private func openOutlineSearch(in app: XCUIApplication) {
        let search = app.buttons["project-outline-search"]
        if !search.exists {
            app.buttons["project-outline-more"].tap()
            XCTAssertTrue(search.waitForExistence(timeout: 3))
        }
        search.tap()
    }

    @MainActor
    func testCachedWorkbenchKeepsConnectionStatusBelowToolbarAndOneDeviceSelector() {
        let app = launchOutline(deviceRows: true, restoring: true)
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        let selectorID = phone ? "phone-device-selector" : "project-outline-devices"
        let devices = app.buttons[selectorID]
        let bar = app.tabBars[phone ? "phone-tab-bar" : "tablet-tab-bar"]
        let create = app.buttons["project-outline-create"]
        let first = app.buttons["outline-chat-header"]
        let restoring = app.staticTexts["workspace-restoring"]
        let connect = app.buttons["workspace-connect"]
        let next = app.buttons["fixture-advance-connection"]
        XCTAssertTrue(restoring.waitForExistence(timeout: 5))
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertTrue(devices.waitForExistence(timeout: 5))
        let original = devices.frame
        let toolbar = create.frame.union(app.buttons["outline-notifications"].frame)
        XCTAssertGreaterThan(original.minY, app.windows.firstMatch.frame.midY)
        XCTAssertLessThanOrEqual(app.windows.firstMatch.frame.maxY - original.maxY, 64)
        XCTAssertLessThanOrEqual(toolbar.maxY, restoring.frame.minY)
        XCTAssertLessThanOrEqual(restoring.frame.maxY, first.frame.minY)
        XCTAssertFalse(create.isEnabled || connect.exists || bar.exists)
        XCTAssertTrue(devices.isHittable)
        XCTAssertEqual(app.buttons.matching(identifier: selectorID).count, 1)

        next.tap()
        XCTAssertTrue(connect.waitForExistence(timeout: 3))
        let readOnly = app.descendants(matching: .any)["workspace-read-only"].firstMatch
        XCTAssertTrue(readOnly.exists)
        let offline = readOnly.frame.union(connect.frame)
        XCTAssertLessThanOrEqual(toolbar.maxY, offline.minY)
        XCTAssertLessThanOrEqual(offline.maxY, first.frame.minY)
        XCTAssertFalse(restoring.exists || create.isEnabled || bar.exists)
        XCTAssertEqual(devices.frame, original)
        connect.tap()
        let close = app.buttons["pairing.close"]
        XCTAssertTrue(close.waitForExistence(timeout: 3))
        close.tap()
        XCTAssertTrue(close.waitForNonExistence(timeout: 3))
        XCTAssertTrue(connect.isHittable)
        devices.tap()
        let menu = app.staticTexts["筛选设备"]
        XCTAssertTrue(menu.waitForExistence(timeout: 3))
        app.buttons["完成"].tap()
        XCTAssertTrue(menu.waitForNonExistence(timeout: 3))

        next.tap()
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        XCTAssertFalse(readOnly.exists || connect.exists || restoring.exists)
        XCTAssertTrue(create.isEnabled && create.isHittable)
        XCTAssertEqual(devices.frame, original)
        let tabs = bar.frame
        XCTAssertLessThanOrEqual(tabs.maxX, original.minX)
        XCTAssertEqual(tabs.midY, original.midY, accuracy: 1)
        for id in ["tab-1", "tab-2", "tab-4", phone ? "tab-5" : "navigation-settings", "tab-0"] {
            let tab = bar.buttons[id]
            tab.tap()
            XCTAssertTrue(tab.isSelected, id)
            XCTAssertEqual(bar.frame, tabs, id)
            XCTAssertEqual(devices.frame, original, id)
            XCTAssertTrue(devices.isHittable, id)
            XCTAssertEqual(app.buttons.matching(identifier: selectorID).count, 1, id)
            if id == "tab-5" {
                let account = app.descendants(matching: .any)["settings.account"].firstMatch
                XCTAssertTrue(account.waitForExistence(timeout: 3))
                account.tap()
                let title = app.navigationBars["我的账号"]
                XCTAssertTrue(title.waitForExistence(timeout: 3))
                XCTAssertFalse(title.buttons["account.profile.edit"].exists)
                XCTAssertEqual(bar.frame, tabs)
                XCTAssertEqual(devices.frame, original)
                title.buttons.firstMatch.tap()
                XCTAssertTrue(account.waitForExistence(timeout: 3))
                XCTAssertEqual(bar.frame, tabs)
                XCTAssertEqual(devices.frame, original)
            }
        }
        XCTAssertTrue(first.waitForExistence(timeout: 3))
        if phone {
            app.buttons["workbench-account"].tap()
            let title = app.navigationBars["我的账号"]
            XCTAssertTrue(title.waitForExistence(timeout: 3))
            XCTAssertFalse(bar.exists || devices.exists)
            title.buttons.firstMatch.tap()
            XCTAssertTrue(devices.waitForExistence(timeout: 3))
            XCTAssertEqual(devices.frame, original)
        }
    }

    @MainActor
    func testWindowFeedbackDoesNotMoveTheOutlineOrDuplicateAcrossTabs() throws {
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        let app = launchOutline(workbench: true, feedback: "empty")
        let bar = app.tabBars[phone ? "phone-tab-bar" : "tablet-tab-bar"]
        let selector = app.buttons[phone ? "phone-device-selector" : "project-outline-devices"]
        let first = app.buttons["outline-chat-header"]
        let result = app.buttons["operation-banner"]
        XCTAssertTrue(bar.waitForExistence(timeout: 3))
        XCTAssertTrue(first.waitForExistence(timeout: 3))
        let firstFrame = first.frame, tabFrame = bar.frame, deviceFrame = selector.frame
        XCTAssertFalse(app.buttons["project-outline-resume"].exists)
        app.buttons["fixture-success"].tap()
        XCTAssertTrue(result.waitForExistence(timeout: 2))
        XCTAssertTrue(result.label.contains("已清理 3 个任务会话"))
        XCTAssertEqual(first.frame, firstFrame)
        if phone {
            XCTAssertLessThanOrEqual(result.frame.maxY, tabFrame.minY)
            XCTAssertGreaterThan(result.frame.minY, tabFrame.minY - 80)
        } else {
            XCTAssertGreaterThanOrEqual(result.frame.minY, app.buttons["project-outline-create"].frame.maxY)
        }
        XCTAssertTrue(result.waitForNonExistence(timeout: 4))
        for tab in ["tab-1", "tab-2", "tab-4", phone ? "tab-5" : "navigation-settings"] {
            bar.buttons[tab].tap()
            XCTAssertTrue(bar.buttons[tab].isSelected)
            app.buttons["fixture-review"].tap()
            XCTAssertTrue(result.waitForExistence(timeout: 2))
            XCTAssertEqual(app.buttons.matching(identifier: "operation-banner").count, 1)
            XCTAssertEqual(bar.frame, tabFrame)
            XCTAssertEqual(selector.frame, deviceFrame)
            bar.buttons["tab-0"].tap()
            XCTAssertTrue(first.waitForExistence(timeout: 3))
            XCTAssertEqual(first.frame, firstFrame)
            XCTAssertEqual(bar.frame, tabFrame)
            XCTAssertEqual(selector.frame, deviceFrame)
        }
    }

    @MainActor
    func testPhoneFeedbackKeepsResumeAndUndoSeparatelyTappable() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        let app = launchOutline(workbench: true, feedback: "recent")
        let resume = app.buttons["project-outline-resume"]
        let banner = app.buttons["operation-banner"]
        let undo = app.buttons["session.cleanup.undoBatch"]
        XCTAssertTrue(resume.waitForExistence(timeout: 3))
        let original = resume.frame
        app.buttons["fixture-success"].tap()
        XCTAssertTrue(banner.waitForExistence(timeout: 2))
        XCTAssertEqual(resume.frame.midY, banner.frame.midY, accuracy: 1)
        XCTAssertLessThanOrEqual(resume.frame.maxX, banner.frame.minX)
        XCTAssertTrue(banner.waitForNonExistence(timeout: 4))
        XCTAssertEqual(resume.frame, original)
        app.buttons["fixture-cleanup"].tap()
        XCTAssertTrue(undo.waitForExistence(timeout: 2))
        XCTAssertTrue(resume.isHittable)
        XCTAssertEqual(resume.frame.midY, undo.frame.midY, accuracy: 1)
        undo.tap()
        XCTAssertTrue(undo.waitForNonExistence(timeout: 2))
        XCTAssertEqual(resume.frame, original)
        app.buttons["fixture-review"].tap()
        XCTAssertTrue(banner.waitForExistence(timeout: 2))
        resume.tap()
        XCTAssertTrue(app.buttons["conversation-task-title"].waitForExistence(timeout: 4))
        XCTAssertFalse(app.tabBars["phone-tab-bar"].exists)
        XCTAssertLessThanOrEqual(app.buttons.matching(identifier: "operation-banner").count, 1)
    }

    @MainActor
    func testFailedReconnectStatusStaysOutsideScrollingContent() {
        let app = launchOutline(deviceRows: true, workbench: true, feedback: "empty")
        let status = app.descendants(matching: .any)["server-connection-status"].firstMatch
        let create = app.buttons["project-outline-create"]
        let original = create.frame
        XCTAssertFalse(status.exists)
        app.buttons["fixture-connection"].tap()
        XCTAssertTrue(status.waitForExistence(timeout: 2))
        let frame = status.frame
        XCTAssertLessThanOrEqual(frame.maxY, create.frame.minY)
        app.scrollViews["project-outline-scroll"].swipeUp()
        XCTAssertEqual(status.frame, frame)
        XCTAssertTrue(create.isHittable)
        app.buttons["fixture-connection"].tap()
        XCTAssertTrue(status.waitForNonExistence(timeout: 2))
        XCTAssertEqual(create.frame, original)
    }

    @MainActor
    func testNotificationButtonStaysAvailableAboveLongAndFilteredOutlines() {
        let app = launchOutline(deviceRows: true)
        let bell = app.buttons["outline-notifications"]
        XCTAssertTrue(bell.isHittable)
        XCTAssertEqual(bell.label, "通知")
        XCTAssertNotEqual(bell.value as? String, "有未读通知")
        let frame = bell.frame
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        let edge: CGFloat = 44
        XCTAssertGreaterThanOrEqual(frame.width, edge)
        XCTAssertGreaterThanOrEqual(frame.height, edge)
        let others = ["search", "more", "create"]
        for id in others {
            let control = app.buttons["project-outline-" + id]
            if !phone && id == "search" && !control.exists { continue }
            XCTAssertTrue(control.isHittable, id)
            if phone || id == "create" {
                XCTAssertLessThanOrEqual(frame.maxX, control.frame.minX, id)
            } else {
                XCTAssertLessThanOrEqual(control.frame.maxX, frame.minX, id)
            }
            XCTAssertEqual(frame.midY, control.frame.midY, accuracy: 1, id)
        }

        app.scrollViews["project-outline-scroll"].swipeUp()
        XCTAssertEqual(bell.frame, frame)
        openOutlineSearch(in: app)
        let field = app.textFields["搜索项目和会话"]
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        field.typeText("fixture")
        if !phone {
            XCTAssertTrue(bell.isHittable)
            XCTAssertEqual(bell.frame, frame)
            XCTAssertGreaterThanOrEqual(field.frame.minY, frame.maxY)
            app.buttons["关闭搜索"].tap()
            XCTAssertTrue(field.waitForNonExistence(timeout: 3))
            XCTAssertTrue(bell.waitForExistence(timeout: 3))
        }
        bell.tap()
        let inbox = app.navigationBars["通知"]
        XCTAssertTrue(inbox.waitForExistence(timeout: 3))
        XCTAssertTrue(app.descendants(matching: .any)["暂无通知"].firstMatch.exists)
        inbox.buttons["完成"].tap()
        XCTAssertTrue(inbox.waitForNonExistence(timeout: 3))
        if phone { XCTAssertEqual(field.value as? String, "fixture") }
        XCTAssertEqual(bell.frame, frame)
    }

    @MainActor
    func testClearAllNotificationsKeepsThePanelOpenAndTheHistoryEmpty() {
        let app = launchOutline(notices: true)
        let bell = app.buttons["outline-notifications"]
        let frame = bell.frame
        bell.tap()
        let panel = app.navigationBars["通知"]
        let clear = panel.buttons["outline-notifications-clear-all"]
        let result = app.buttons["operation-history-fixture-result"]
        let empty = app.descendants(matching: .any)["暂无通知"].firstMatch
        XCTAssertTrue(result.waitForExistence(timeout: 3))
        XCTAssertTrue(clear.isHittable)
        XCTAssertEqual(clear.label, "全部清除")
        XCTAssertGreaterThanOrEqual(clear.frame.height, 44)
        XCTAssertEqual(clear.frame.width, clear.frame.height, accuracy: 1)
        clear.tap()
        XCTAssertTrue(empty.waitForExistence(timeout: 3))
        XCTAssertFalse(result.exists)
        XCTAssertFalse(clear.exists)
        panel.buttons["完成"].tap()
        XCTAssertTrue(panel.waitForNonExistence(timeout: 3))
        XCTAssertEqual(bell.frame, frame)
        XCTAssertNotEqual(bell.value as? String, "有未读通知")
        bell.tap()
        XCTAssertTrue(empty.waitForExistence(timeout: 3))
        XCTAssertFalse(clear.exists)
    }

    @MainActor
    func testRemoteFailureAndOperationResultsDoNotInterruptTheOutline() {
        let app = launchOutline(notices: true)
        let more = app.buttons["project-outline-more"]
        let notifications = app.buttons["outline-notifications"]
        XCTAssertTrue(notifications.isHittable)
        XCTAssertEqual(notifications.value as? String, "有未读通知")
        let frame = notifications.frame
        XCTAssertFalse(app.descendants(matching: .any)["server-connection-status"].exists)
        XCTAssertFalse(app.staticTexts["fixture-repository"].exists)
        notifications.tap()
        let result = app.buttons["operation-history-fixture-result"]
        XCTAssertTrue(result.waitForExistence(timeout: 3))
        app.navigationBars["通知"].buttons["完成"].tap()
        XCTAssertTrue(result.waitForNonExistence(timeout: 3))
        XCTAssertNotEqual(notifications.value as? String, "有未读通知")
        XCTAssertEqual(notifications.frame, frame)

        more.tap()
        let issues = app.buttons["设备连接异常"]
        XCTAssertTrue(issues.waitForExistence(timeout: 3))
        XCTAssertFalse(app.menus.buttons["通知"].exists)
        issues.tap()
        let devices = app.navigationBars["设备连接异常"]
        XCTAssertTrue(devices.waitForExistence(timeout: 3))
        devices.buttons["完成"].tap()
        XCTAssertTrue(devices.waitForNonExistence(timeout: 3))
        notifications.tap()
        XCTAssertTrue(result.waitForExistence(timeout: 3))
        result.tap()
        XCTAssertTrue(app.navigationBars["操作结果"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["fixture-repository"].exists)
        XCTAssertFalse(app.buttons["查看详情"].exists)
    }

    @MainActor
    func testPhoneWorkbenchOpensLayoutAndSortFromMoreMenu() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        let app = launchOutline()
        let create = app.buttons["project-outline-create"]
        let more = app.buttons["project-outline-more"]
        XCTAssertTrue(create.isHittable)
        XCTAssertEqual(create.label, "新建")
        XCTAssertTrue(more.isHittable)
        XCTAssertGreaterThanOrEqual(more.frame.height, 44)
        XCTAssertLessThanOrEqual(more.frame.maxX, create.frame.minX)
        more.tap()
        for label in ["项目分组", "平铺卡片", "紧凑列表", "默认顺序", "最近更新", "名称"] {
            XCTAssertTrue(app.buttons[label].waitForExistence(timeout: 3), label)
        }
        for label in ["新建项目", "新建会话", "新建聊天", "查看归档会话", "更多功能", "资源管理", "自动化任务", "Worktree"] {
            XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch.exists, label)
        }
        app.buttons["紧凑列表"].tap()
        XCTAssertTrue(app.buttons["紧凑列表"].waitForNonExistence(timeout: 3))
        XCTAssertEqual(more.value as? String, "紧凑列表 · 最近更新")
        more.tap()
        app.buttons["默认顺序"].tap()
        XCTAssertTrue(app.buttons["默认顺序"].waitForNonExistence(timeout: 3))
        XCTAssertEqual(more.value as? String, "紧凑列表 · 默认顺序")
    }

    @MainActor
    func testTabletViewAndSortStaySeparateFromCreation() throws {
        guard UIDevice.current.userInterfaceIdiom == .pad else { throw XCTSkip("iPad layout") }
        let app = launchOutline()
        let more = app.buttons["project-outline-more"]
        XCTAssertTrue(more.isHittable)
        more.tap()
        XCTAssertTrue(app.buttons["任务列表"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["资源管理"].exists)
        app.buttons["任务列表"].tap()
        XCTAssertTrue(app.buttons["任务列表"].waitForNonExistence(timeout: 3))
        XCTAssertTrue((more.value as? String)?.hasPrefix("任务列表") == true)
        more.tap()
        XCTAssertTrue(app.buttons["最近更新"].waitForExistence(timeout: 3))
        app.buttons["最近更新"].tap()
        XCTAssertTrue(app.buttons["最近更新"].waitForNonExistence(timeout: 3))
        XCTAssertEqual(more.value as? String, "任务列表 · 最近更新")
        XCTAssertTrue(app.buttons["project-outline-create"].isHittable)
    }

    @MainActor
    private func assertTabletDeviceButton(in app: XCUIApplication, beside bar: XCUIElement) {
        let devices = app.buttons["project-outline-devices"]
        XCTAssertTrue(devices.waitForExistence(timeout: 3) && devices.isHittable)
        XCTAssertEqual(app.buttons.matching(identifier: "project-outline-devices").count, 1)
        XCTAssertFalse(bar.descendants(matching: .any)["project-outline-devices"].firstMatch.exists)
        XCTAssertEqual(devices.frame.minX - bar.frame.maxX, 10, accuracy: 1)
        XCTAssertEqual(devices.frame.minY, bar.frame.minY, accuracy: 1)
        XCTAssertEqual(devices.frame.maxY, bar.frame.maxY, accuracy: 1)
        XCTAssertEqual(devices.frame.width, 48, accuracy: 1)
        XCTAssertEqual(devices.frame.height, devices.frame.width, accuracy: 1)
        XCTAssertLessThanOrEqual(devices.frame.maxX, app.windows.firstMatch.frame.maxX)
    }

    @MainActor
    func testTabletSearchExpandsBelowTheStableAccountAndActions() throws {
        guard UIDevice.current.userInterfaceIdiom == .pad else { throw XCTSkip("iPad layout") }
        let app = launchOutline(workbench: true)
        let account = app.buttons["workbench-account"]
        let devices = app.buttons["project-outline-devices"]
        let tabs = app.tabBars["tablet-tab-bar"]
        let search = app.buttons["project-outline-search"]
        let create = app.buttons["project-outline-create"]
        let bot = app.buttons["outline-chat-header"]
        XCTAssertTrue(account.waitForExistence(timeout: 3) && account.isHittable)
        assertTabletDeviceButton(in: app, beside: tabs)
        let more = app.buttons["project-outline-more"]
        let bell = app.buttons["outline-notifications"]
        let accountFrame = account.frame
        let createFrame = create.frame
        let compact = app.scrollViews["project-outline-scroll"].frame.width < 350
        XCTAssertEqual(search.exists, !compact)
        XCTAssertEqual(accountFrame.midY, createFrame.midY, accuracy: 1)
        XCTAssertLessThanOrEqual(accountFrame.maxX, (compact ? more : search).frame.minX)
        XCTAssertLessThanOrEqual(more.frame.maxX, bell.frame.minX)
        XCTAssertLessThanOrEqual(bell.frame.maxX, createFrame.minX)
        XCTAssertEqual(createFrame.width, 44, accuracy: 1)
        XCTAssertEqual(createFrame.height, 44, accuracy: 1)
        XCTAssertLessThan(create.frame.maxY, devices.frame.minY)
        let start = bot.frame
        let original = devices.frame
        XCTAssertFalse(app.textFields["搜索项目和会话"].exists)
        openOutlineSearch(in: app)
        let field = app.textFields["搜索项目和会话"]
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        // A software keyboard can lift the whole bottom bar.
        XCTAssertEqual(devices.frame.minX, original.minX, accuracy: 1)
        assertTabletDeviceButton(in: app, beside: tabs)
        XCTAssertTrue(account.isHittable && devices.isHittable)
        XCTAssertEqual(account.frame, accountFrame)
        XCTAssertEqual(create.frame, createFrame)
        XCTAssertEqual(bot.frame.minY, start.minY + 44, accuracy: 1)
        field.typeText("fixture")
        app.buttons["关闭搜索"].tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 3))
        XCTAssertEqual(bot.frame.minY, start.minY, accuracy: 1)
        devices.tap()
        XCTAssertTrue(app.staticTexts["筛选设备"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["全部设备"].isHittable)
        app.buttons["完成"].tap()
        XCTAssertTrue(app.staticTexts["筛选设备"].waitForNonExistence(timeout: 3))
        XCTAssertTrue(tabs.buttons["tab-0"].isSelected)
        XCTAssertEqual(devices.frame, original)
        devices.tap()
        let manage = app.buttons["设备管理"]
        XCTAssertTrue(manage.waitForExistence(timeout: 3))
        manage.tap()
        let management = app.navigationBars["设备管理"]
        XCTAssertTrue(management.waitForExistence(timeout: 3))
        management.buttons["完成"].tap()
        XCTAssertTrue(management.waitForNonExistence(timeout: 3))
        XCTAssertTrue(tabs.buttons["tab-0"].isSelected)
        assertTabletDeviceButton(in: app, beside: tabs)
        account.tap()
        XCTAssertTrue(app.buttons["完成"].waitForExistence(timeout: 3))
        app.buttons["完成"].tap()
        XCTAssertTrue((compact ? more : search).isHittable)
    }

    @MainActor
    func testTabletDividerResizesOutlineAndBottomBarWithoutCollapsing() throws {
        guard UIDevice.current.userInterfaceIdiom == .pad else { throw XCTSkip("iPad layout") }
        let app = launchOutline(deviceRows: true, workbench: true)
        let outline = app.scrollViews["project-outline-scroll"]
        guard outline.frame.width > 294, !app.descendants(matching: .any)["compact-workspace"].firstMatch.exists
        else { throw XCTSkip("Requires room for a resizable outline") }
        let divider = app.descendants(matching: .any)["workbench-column-divider"].firstMatch
        let bar = app.tabBars["tablet-tab-bar"]
        let devices = app.buttons["project-outline-devices"]
        XCTAssertTrue(divider.waitForExistence(timeout: 3))
        XCTAssertEqual(divider.frame.midX, outline.frame.maxX, accuracy: 1)
        let project = app.buttons["project-header-project:fixture"]
        let session = app.buttons["outline-session-fixture-row"]
        XCTAssertTrue(project.waitForExistence(timeout: 3))
        if !session.exists { project.tap() }
        func checkSessionColumn() {
            XCTAssertTrue(session.waitForExistence(timeout: 3))
            XCTAssertTrue(session.isHittable)
            // The card starts 2 pt inside the row, aligned to the 26 pt avatar's trailing edge.
            XCTAssertEqual(session.frame.minX + 2, project.frame.minX + 26, accuracy: 1)
            XCTAssertEqual(session.frame.maxX, outline.frame.maxX - 6, accuracy: 1)
        }
        checkSessionColumn()
        let start = divider.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        start.press(forDuration: 0.15, thenDragTo: start.withOffset(CGVector(dx: -140, dy: 0)))
        XCTAssertEqual(outline.frame.width, 294, accuracy: 1)
        checkSessionColumn()
        XCTAssertTrue(divider.isHittable)
        XCTAssertEqual(divider.frame.midX, outline.frame.maxX, accuracy: 1)
        XCTAssertFalse(app.buttons["project-outline-search"].exists)
        XCTAssertTrue(app.buttons["project-outline-create"].isHittable)
        assertTabletDeviceButton(in: app, beside: bar)
        let bottom = bar.frame.union(devices.frame)
        XCTAssertEqual(bottom.midX, outline.frame.midX, accuracy: 1)
        openOutlineSearch(in: app)
        let field = app.textFields["搜索项目和会话"]
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        app.buttons["关闭搜索"].tap()
        XCTAssertTrue(field.waitForNonExistence(timeout: 3))
        bar.buttons["navigation-settings"].tap()
        XCTAssertTrue(outline.waitForNonExistence(timeout: 3))
        XCTAssertEqual(bar.frame.union(devices.frame), bottom)
        bar.buttons["tab-0"].tap()
        XCTAssertTrue(outline.waitForExistence(timeout: 3))
        XCTAssertEqual(outline.frame.width, 294, accuracy: 1)
        checkSessionColumn()
        XCTAssertEqual(bar.frame.union(devices.frame), bottom)
        let grip = divider.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        grip.press(forDuration: 0.15, thenDragTo: grip.withOffset(CGVector(dx: 74, dy: 0)))
        XCTAssertGreaterThan(outline.frame.width, 294)
        checkSessionColumn()
        XCTAssertEqual(bar.frame.union(devices.frame).midX, outline.frame.midX, accuracy: 1)
    }

    @MainActor
    func testProjectDeviceNameExpandsInPlaceAndDismissesOnScroll() {
        let app = launchOutline(deviceRows: true)
        let header = app.buttons["project-header-project:fixture"]
        let first = app.buttons["project-device-project:fixture"]
        let second = app.buttons["project-device-project:device-1"]
        XCTAssertTrue(second.waitForExistence(timeout: 5))
        let titleFrame = header.frame
        let closed = first.frame
        XCTAssertGreaterThanOrEqual(closed.minX, titleFrame.maxX - 1)
        let disclosure = header.value as? String
        XCTAssertEqual(closed.width, 44, accuracy: 1)
        XCTAssertEqual(closed.height, 44, accuracy: 1)
        XCTAssertFalse(first.label.isEmpty)

        first.tap()
        XCTAssertEqual(header.value as? String, disclosure)
        XCTAssertGreaterThan(first.frame.width, closed.width)
        XCTAssertEqual(first.frame.minX, closed.minX, accuracy: 1)
        XCTAssertEqual(first.frame.height, closed.height, accuracy: 1)
        XCTAssertEqual(header.frame, titleFrame)
        XCTAssertTrue(second.isHittable)
        second.tap()
        XCTAssertEqual(first.frame, closed)
        let expanded = second.frame
        XCTAssertGreaterThan(expanded.width, closed.width)
        let scroll = app.scrollViews["project-outline-scroll"]
        let start = scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.65))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -54)),
                    withVelocity: .slow, thenHoldForDuration: 0.15)
        XCTAssertLessThan(second.frame.minY, expanded.minY - 5)
        XCTAssertEqual(second.frame.width, closed.width, accuracy: 1)
    }

    @MainActor
    func testPhoneWorkbenchReturnsWithRenderedSessionsWithoutScrolling() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        let app = launchOutline(deviceRows: true, serverID: UUID().uuidString)
        let header = app.buttons["project-header-project:fixture"]
        XCTAssertTrue(header.waitForExistence(timeout: 5))
        let row = app.buttons["outline-session-fixture-row"]
        if !row.exists { header.tap() }
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        XCTAssertTrue(row.isHittable)
        let original = row.frame.minY
        let timeline = app.collectionViews["conversation-timeline"]
        for cycle in 1...100 {
            row.tap()
            XCTAssertTrue(timeline.waitForExistence(timeout: 5), "Opening \(cycle)")
            app.navigationBars.firstMatch.buttons.firstMatch.tap()
            XCTAssertTrue(row.waitForExistence(timeout: 4), "Return \(cycle)")
            XCTAssertTrue(row.isHittable, "Return \(cycle)")
            XCTAssertEqual(row.frame.minY, original, accuracy: 1, "Return \(cycle)")
            // Accessibility can still report a row in a blank rendering.
            // Sample its pixels in memory before any further interaction.
            let pixels = try XCTUnwrap(row.screenshot().image.cgImage)
            var gray = [UInt8](repeating: 0, count: 160 * 32)
            try gray.withUnsafeMutableBytes { buffer in
                let context = try XCTUnwrap(CGContext(data: buffer.baseAddress, width: 160, height: 32,
                    bitsPerComponent: 8, bytesPerRow: 160, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0))
                context.draw(pixels, in: CGRect(x: 0, y: 0, width: 160, height: 32))
            }
            XCTAssertGreaterThan(Int(gray.max()!) - Int(gray.min()!), 20, "Blank session row after return \(cycle)")
        }
        print("workbench return cycles=100 with rendered and hittable session, no intervening scroll")
    }

    @MainActor
    func testConversationTitleCopiesWithoutOpeningDetails() {
        let app = launchOutline()
        let project = app.buttons["project-header-project:fixture"]
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        let row = app.buttons["outline-session-fixture-row"]
        if !row.exists { project.tap() }
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        row.tap()

        let title = app.buttons["conversation-task-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertTrue(title.label.contains("已有任务会话"))
        XCTAssertFalse(app.buttons["conversation-actions"].exists)
        title.tap()
        let feedback = app.staticTexts["brief-feedback"]
        XCTAssertTrue(feedback.waitForExistence(timeout: 2))
        XCTAssertEqual(feedback.label, "标题已复制")
        XCTAssertTrue(title.isHittable)

        if UIDevice.current.userInterfaceIdiom == .phone {
            let info = app.buttons["conversation-open-detail"]
            XCTAssertTrue(info.isHittable)
            XCTAssertGreaterThanOrEqual(info.frame.minX, title.frame.maxX)
            XCTAssertGreaterThanOrEqual(info.frame.width, 44)
            XCTAssertGreaterThanOrEqual(info.frame.height, 44)
            info.tap()
            let back = app.buttons["conversation-detail-back"]
            XCTAssertTrue(back.waitForExistence(timeout: 5))
            back.tap()
            XCTAssertTrue(title.waitForExistence(timeout: 5))
            XCTAssertTrue(info.isHittable)
        }
    }

    @MainActor
    func testPhoneProjectHeaderKeepsCreationInLongPressMenu() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        let app = launchOutline()
        let header = app.buttons["project-header-project:fixture"]
        XCTAssertTrue(header.waitForExistence(timeout: 5))
        let session = app.buttons["outline-session-fixture-row"]
        if !session.exists { header.tap() }
        XCTAssertTrue(session.waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["project-outline-create"].isHittable)
        let perProject = NSPredicate(format: "label BEGINSWITH %@ AND label ENDSWITH %@", "在", "新建任务会话")
        XCTAssertFalse(app.buttons.matching(perProject).firstMatch.exists)
        let menuItem = app.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ AND identifier != %@", "新建会话", "project-outline-create")).firstMatch
        XCTAssertFalse(menuItem.exists)
        header.press(forDuration: 0.8)
        XCTAssertTrue(menuItem.waitForExistence(timeout: 3))
        menuItem.tap()
        let title = app.staticTexts["conversation-creation-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 3))
        XCTAssertTrue(title.label.contains("示例项目"))
        XCTAssertFalse(app.buttons["名称与优先级"].exists)
        XCTAssertFalse(app.textFields["task-create-title"].exists)
        XCTAssertTrue(app.descendants(matching: .any)["conversation-composer-input"].exists)
        XCTAssertTrue(app.buttons["发送"].exists)
        app.buttons["返回"].tap()
        XCTAssertTrue(session.waitForExistence(timeout: 3))
    }

    @MainActor
    func testPhoneGroupedSwipeKeepsRenamePastTheGuideAndClosesOnScroll() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        let app = launchOutline(deviceRows: true)
        let section = app.buttons["outline-chat-header"]
        if section.value as? String != "已展开" { section.tap() }
        let bot = app.buttons.matching(NSPredicate(format: "identifier ENDSWITH %@", "bot:local:role:role")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 3))
        if bot.value as? String != "已展开" { bot.tap() }
        let chat = app.buttons["outline-session-existing"]
        XCTAssertTrue(chat.waitForExistence(timeout: 3))
        let rowBounds = chat.frame
        // The 1 pt guide is centered under the 31 pt header avatar.
        let guideEnd = bot.frame.minX + 16
        let start = chat.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 104, dy: 0)),
                    withVelocity: .slow, thenHoldForDuration: 0.15)
        let rename = app.buttons["session-swipe-rename"]
        XCTAssertTrue(rename.waitForExistence(timeout: 3))
        XCTAssertTrue(rename.isHittable)
        XCTAssertGreaterThan(rename.frame.minX, guideEnd)
        XCTAssertGreaterThanOrEqual(rename.frame.height, 44)
        XCTAssertGreaterThanOrEqual(rename.frame.minY, rowBounds.minY)
        XCTAssertLessThanOrEqual(rename.frame.maxY, rowBounds.maxY)
        let list = app.scrollViews["project-outline-scroll"]
        list.swipeUp()
        XCTAssertTrue(rename.waitForNonExistence(timeout: 3))
        list.swipeDown()
        XCTAssertTrue(chat.waitForExistence(timeout: 3))
        XCTAssertFalse(rename.exists)
        XCTAssertFalse(app.collectionViews["conversation-timeline"].exists)
    }

    @MainActor
    func testPhoneTaskSwipesRevealActionsWithoutOpeningTheConversation() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone layout") }
        let app = XCUIApplication()
        app.launch()
        let task = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "project-task-")).firstMatch
        guard task.waitForExistence(timeout: 10), task.isHittable,
              !app.buttons["返回活动会话"].exists else {
            throw XCTSkip("Requires a paired iPhone with an active task row")
        }
        let bounds = task.frame
        func point(_ position: CGFloat) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
                dx: bounds.minX + bounds.width * position, dy: bounds.minY + 18))
        }
        func drag(_ start: XCUICoordinate, dx: CGFloat) {
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: dx, dy: 0)),
                        withVelocity: .slow, thenHoldForDuration: 0.15)
        }
        drag(point(0.70), dx: -104)
        let archive = app.buttons["session-swipe-archive"]
        XCTAssertTrue(archive.waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["session-swipe-delete"].isHittable)
        XCTAssertFalse(app.collectionViews["conversation-timeline"].exists)
        point(0.20).tap()
        let closed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: archive)
        XCTAssertEqual(XCTWaiter.wait(for: [closed], timeout: 3), .completed)
        XCTAssertFalse(app.collectionViews["conversation-timeline"].exists)

        drag(point(0.28), dx: 104)
        let rename = app.buttons["session-swipe-rename"]
        XCTAssertTrue(rename.waitForExistence(timeout: 3))
        XCTAssertFalse(archive.exists)
        rename.tap()
        let sheet = app.navigationBars["重命名会话"]
        XCTAssertTrue(sheet.waitForExistence(timeout: 3))
        sheet.buttons["取消"].tap()
    }

    @MainActor
    func testBotHeaderStaysInPlaceWhenTappingTrailingSpaceToCollapse() {
        let app = launchOutline(deviceRows: true, chatRows: true)
        let header = app.buttons["outline-chat-header"]
        let role = app.buttons.matching(NSPredicate(format: "identifier ENDSWITH %@", "bot:local:role:role")).firstMatch
        let project = app.buttons["project-header-project:fixture"]
        XCTAssertTrue(header.waitForExistence(timeout: 5))
        if header.value as? String == "已展开" { header.tap() }
        XCTAssertTrue(project.waitForExistence(timeout: 3))
        XCTAssertEqual(header.value as? String, "已折叠")
        let initial = header.frame
        let projectY = project.frame.minY
        // Tap the same screen position even if the header moves during expansion.
        let origin = app.frame.origin
        let trailingSpace = app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(
            dx: initial.maxX - origin.x - 24, dy: initial.midY - origin.y))
        for _ in 0..<2 {
            header.coordinate(withNormalizedOffset: CGVector(dx: 0.12, dy: 0.5)).tap()
            XCTAssertTrue(role.waitForExistence(timeout: 3))
            XCTAssertEqual(header.value as? String, "已展开")
            XCTAssertEqual(header.frame.minY, initial.minY, accuracy: 1)

            trailingSpace.tap()
            XCTAssertTrue(role.waitForNonExistence(timeout: 3))
            XCTAssertEqual(header.value as? String, "已折叠")
            XCTAssertTrue(project.waitForExistence(timeout: 3))
            XCTAssertEqual(header.frame.minY, initial.minY, accuracy: 1)
            XCTAssertEqual(project.frame.minY, projectY, accuracy: 1)
        }
    }

    @MainActor
    func testBotActionsCollapseAndRememberOnlyExplicitGroups() {
        let app = launchOutline(chatRows: true, serverID: UUID().uuidString)
        let header = app.buttons["outline-chat-header"]
        let collapse = app.buttons["outline-collapse-bots"]
        let create = app.buttons["outline-create-bot"]
        let bot = app.buttons.matching(NSPredicate(format: "identifier ENDSWITH %@", "bot:local:role:role")).firstMatch
        let session = app.buttons["outline-session-existing"]
        XCTAssertTrue(header.waitForExistence(timeout: 4))
        XCTAssertEqual(collapse.label, "全部收起")
        XCTAssertEqual(create.label, "新建 BOT")
        XCTAssertLessThanOrEqual(header.frame.maxX, collapse.frame.minX + 1)
        XCTAssertLessThanOrEqual(collapse.frame.maxX, create.frame.minX + 1)
        for button in [collapse, create] {
            XCTAssertGreaterThanOrEqual(button.frame.width, 44)
            XCTAssertGreaterThanOrEqual(button.frame.height, 44)
        }
        if header.value as? String != "已展开" { header.tap() }
        XCTAssertTrue(bot.waitForExistence(timeout: 3))
        XCTAssertEqual(bot.value as? String, "已折叠")
        XCTAssertFalse(collapse.isEnabled)
        bot.tap()
        XCTAssertTrue(collapse.wait(for: \.isEnabled, toEqual: true, timeout: 3))
        header.tap()
        XCTAssertTrue(bot.waitForNonExistence(timeout: 3))
        header.tap()
        wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "已展开"), object: bot)], timeout: 3)
        app.terminate()
        app.launch()
        XCTAssertTrue(bot.waitForExistence(timeout: 5))
        XCTAssertEqual(bot.value as? String, "已展开")
        collapse.tap()
        wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "已折叠"), object: bot)], timeout: 3)
        XCTAssertEqual(header.value as? String, "已展开")
        XCTAssertFalse(collapse.isEnabled)
        XCTAssertFalse(session.exists)
        app.terminate()
        app.launch()
        XCTAssertTrue(bot.waitForExistence(timeout: 5))
        XCTAssertEqual(bot.value as? String, "已折叠")
    }

    @MainActor
    func testBotShowsFiveRowsUntilExplicitRevealAndCollapseResetsThePreview() {
        let app = launchOutline(chatRows: true)
        let header = app.buttons["outline-chat-header"]
        if header.value as? String != "已展开" { header.tap() }
        let bot = app.buttons.matching(NSPredicate(format: "identifier ENDSWITH %@", "bot:local:role:role")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 3))
        if bot.value as? String == "已折叠" { bot.tap() }
        let more = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'outline-more-'")).firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 3))
        XCTAssertTrue(more.label.contains("20"))
        let chats = NSPredicate(format: "identifier BEGINSWITH 'outline-session-chat-' OR identifier == 'outline-session-existing'")
        XCTAssertEqual(app.buttons.matching(chats).count, 5)
        more.tap()
        XCTAssertTrue(more.waitForNonExistence(timeout: 3))
        app.buttons["outline-collapse-bots"].tap()
        bot.tap()
        XCTAssertTrue(more.waitForExistence(timeout: 3))
        XCTAssertTrue(more.label.contains("20"))
    }

    @MainActor
    func testBotSearchRevealsMatchesWithoutPersistingExpansion() {
        let app = launchOutline(chatRows: true)
        let header = app.buttons["outline-chat-header"]
        if header.value as? String != "已展开" { header.tap() }
        openOutlineSearch(in: app)
        let field = app.textFields["搜索项目和会话"]
        XCTAssertTrue(field.waitForExistence(timeout: 3))
        field.typeText("24")
        let session = app.buttons["outline-session-chat-24"]
        XCTAssertTrue(session.waitForExistence(timeout: 3))
        XCTAssertFalse(app.buttons["outline-collapse-bots"].isEnabled)
        app.buttons["关闭搜索"].tap()
        XCTAssertTrue(session.waitForNonExistence(timeout: 3))
        XCTAssertEqual(header.value as? String, "已展开")
    }

    @MainActor
    func testBotCreationFromEmptyOutlineAndStartChat() {
        let app = launchOutline(emptyBots: true)
        let create = app.buttons["outline-create-bot"]
        XCTAssertTrue(create.waitForExistence(timeout: 4))
        create.tap()
        let name = app.textFields["role-editor-name"]
        let submit = app.buttons["role-create-submit"]
        XCTAssertTrue(name.waitForExistence(timeout: 4))
        XCTAssertFalse(submit.isEnabled)
        name.tap()
        name.typeText("MeetingBot")
        XCTAssertTrue(submit.wait(for: \.isEnabled, toEqual: true, timeout: 3))
        app.buttons["role-create-cancel"].tap()
        app.buttons["继续编辑"].tap()
        XCTAssertEqual(name.value as? String, "MeetingBot")
        submit.tap()
        let created = app.buttons.matching(NSPredicate(format: "identifier ENDSWITH %@", "bot:local:role:created")).firstMatch
        XCTAssertTrue(created.waitForExistence(timeout: 5))
        XCTAssertTrue(created.label.contains("MeetingBot"))
        XCTAssertFalse(app.staticTexts["conversation-creation-title"].exists)
        XCTAssertFalse(app.buttons["outline-collapse-bots"].isEnabled)
        created.tap()
        let role = app.buttons["BOT"]
        XCTAssertTrue(role.waitForExistence(timeout: 4))
        wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "MeetingBot"), object: role)], timeout: 4)
    }

    @MainActor
    func testBotOptionalSkillsAndDiscardLeaveOutlineUntouched() {
        let app = launchOutline(emptyBots: true)
        let header = app.buttons["outline-chat-header"]
        if header.value as? String == "已展开" { header.tap() }
        app.buttons["outline-create-bot"].tap()
        let skills = app.buttons["role-create-skills"]
        XCTAssertTrue(skills.waitForExistence(timeout: 4))
        if !skills.isHittable { app.swipeUp() }
        skills.tap()
        let toggle = app.switches["会议纪要"].firstMatch
        XCTAssertTrue(toggle.waitForExistence(timeout: 4))
        toggle.tap()
        app.navigationBars["BOT 技能"].buttons.firstMatch.tap()
        let cancel = app.buttons["role-create-cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 3))
        cancel.tap()
        app.buttons["放弃草稿"].tap()
        XCTAssertTrue(header.waitForExistence(timeout: 3))
        XCTAssertEqual(header.value as? String, "已折叠")
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "identifier ENDSWITH %@", "bot:local:role:created")).firstMatch.exists)
    }

    @MainActor
    func testOutlineExpandedBotOverridesProjectAndPreselectsItsRole() {
        let app = launchOutline()
        let project = app.buttons["project-header-project:fixture"]
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        if project.value as? String == "已展开" { project.tap() }
        project.tap()
        let section = app.buttons["outline-chat-header"]
        if section.value as? String == "已折叠" { section.tap() }
        let bot = app.buttons.matching(NSPredicate(format: "identifier ENDSWITH %@", "bot:local:role:role")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 3))
        if bot.value as? String == "已展开" { bot.tap() }
        bot.tap()
        let chat = app.buttons["outline-session-existing"]
        XCTAssertTrue(chat.waitForExistence(timeout: 3))
        XCTAssertTrue(chat.label.contains("这是聊天回复。"))
        app.buttons["project-outline-create"].tap()
        let role = app.buttons["BOT"]
        XCTAssertTrue(role.waitForExistence(timeout: 3))
        wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Role"), object: role)],
             timeout: 3)
    }

    @MainActor
    func testOutlinePlusFollowsManualProjectExpansionAndIgnoresCollapse() {
        let app = launchOutline(deviceRows: true)
        let first = app.buttons["project-header-project:fixture"]
        let second = app.buttons["project-header-project:device-1"]
        XCTAssertTrue(second.waitForExistence(timeout: 5))
        if first.value as? String != "已展开" { first.tap() }
        if second.value as? String == "已展开" { second.tap() }
        second.tap()
        XCTAssertEqual(second.value as? String, "已展开")
        first.tap()
        XCTAssertEqual(first.value as? String, "已折叠")
        app.buttons["project-outline-create"].tap()
        let title = app.staticTexts["conversation-creation-title"]
        XCTAssertTrue(title.waitForExistence(timeout: 3))
        XCTAssertTrue(title.label.contains("项目 1"), title.label)
    }

    @MainActor
    func testOutlinePlusOpensCreationComposerDirectly() throws {
        let app = launchOutline()
        let plus = app.buttons["project-outline-create"]
        plus.tap()
        let heading = app.staticTexts["conversation-creation-title"]
        XCTAssertTrue(heading.waitForExistence(timeout: 2))
        XCTAssertFalse(heading.label.isEmpty)
        XCTAssertTrue(app.descendants(matching: .any)["conversation-composer-input"].exists)
        XCTAssertTrue(app.buttons["发送"].exists)
        app.buttons["creation-project-button"].tap()
        XCTAssertTrue(app.buttons["新建项目"].waitForExistence(timeout: 3))
        app.buttons["不在项目中工作"].tap()
        app.buttons["返回"].tap()
        XCTAssertTrue(plus.waitForExistence(timeout: 2))
    }

    @MainActor
    func testPlainProjectDirectoryKeepsTheNameFieldNextToTheDirectorySection() {
        let app = launchOutline()
        app.buttons["project-outline-create"].tap()
        app.buttons["creation-project-button"].tap()
        let newProject = app.buttons["新建项目"]
        XCTAssertTrue(newProject.waitForExistence(timeout: 3))
        newProject.tap()
        let choose = app.buttons["选择项目目录"]
        XCTAssertTrue(choose.waitForExistence(timeout: 5))
        let create = app.navigationBars["新建项目"].buttons["创建"]
        XCTAssertFalse(create.isEnabled)
        let name = app.textFields.firstMatch
        let gap = name.frame.minY - choose.frame.maxY

        choose.tap()
        let select = app.buttons["选择此目录"]
        XCTAssertTrue(select.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        select.tap()
        let directory = app.buttons["F:/projects/sample"]
        XCTAssertTrue(directory.waitForExistence(timeout: 5))
        XCTAssertTrue(create.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        XCTAssertEqual(name.frame.minY - directory.frame.maxY, gap, accuracy: 2)
        app.navigationBars["新建项目"].buttons["取消"].tap()
        XCTAssertTrue(app.buttons["creation-project-button"].waitForExistence(timeout: 3))
    }

    @MainActor
    func testUnrelatedDeletionDoesNotShowABannerOrBlockFirstMessage() {
        let app = launchOutline(lostDeletion: true)
        let deletion = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "删除会话")).firstMatch
        XCTAssertFalse(deletion.exists)
        XCTAssertFalse(app.buttons["核对"].exists)
        app.buttons["project-outline-create"].tap()
        let input = app.descendants(matching: .any)["conversation-composer-input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 3))
        XCTAssertFalse(deletion.exists)
        XCTAssertFalse(app.buttons["核对创建结果"].exists)
        let send = app.buttons["发送"]
        XCTAssertFalse(send.isEnabled)
        input.tap()
        input.typeText("send during cleanup")
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 3))
        send.tap()
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "outline-creation-")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 3))
        XCTAssertTrue(row.label.contains("send during cleanup"))
        XCTAssertFalse(deletion.exists)
    }

    @MainActor
    func testProjectAllowsTwoCreationsBeforeEitherReceiptArrives() {
        let app = launchOutline()
        let project = app.buttons["project-header-project:fixture"]
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        if project.value as? String == "已展开" { project.tap() }
        project.tap()

        let create = app.buttons["project-outline-create"]
        let rows = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "outline-creation-"))
        for text in ["first request", "second request"] {
            create.tap()
            let title = app.staticTexts["conversation-creation-title"]
            XCTAssertTrue(title.waitForExistence(timeout: 3))
            XCTAssertTrue(title.label.contains("示例项目"))
            let input = app.descendants(matching: .any)["conversation-composer-input"].firstMatch
            XCTAssertTrue(input.waitForExistence(timeout: 3))
            input.tap()
            input.typeText(text)
            let send = app.buttons["发送"]
            XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 3))
            send.tap()
            XCTAssertTrue(create.waitForExistence(timeout: 3))
            XCTAssertTrue(rows.firstMatch.label.contains(text))
        }
        XCTAssertEqual(rows.count, 2)
        XCTAssertTrue(rows.element(boundBy: 1).label.contains("first request"))
        XCTAssertTrue(rows.allElementsBoundByIndex.allSatisfy { $0.label.contains("创建中") })
    }

    @MainActor
    func testCreationAppearsBeforeReceiptAndAllowsSwitchingSessions() throws {
        let app = launchOutline()
        app.buttons["project-outline-create"].tap()
        let input = app.descendants(matching: .any)["conversation-composer-input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 3))
        input.tap()
        input.typeText("first message")
        app.buttons["发送"].tap()
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "outline-creation-")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 2))
        XCTAssertTrue(row.label.contains("first message") && row.label.contains("创建中"))
        let bot = app.buttons.matching(NSPredicate(format: "identifier ENDSWITH %@", "bot:local:role:role")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 2))
        if bot.value as? String != "已展开" { bot.tap() }
        let existing = app.buttons["outline-session-existing"]
        XCTAssertTrue(existing.isHittable)
        existing.tap()
        let heading = app.buttons["conversation-task-title"]
        XCTAssertTrue(heading.waitForExistence(timeout: 2))
        XCTAssertTrue(heading.label.contains("原有聊天"))
        let back = app.buttons["conversation-back"]
        if back.exists { back.tap() }
        let failure = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "创建未完成"), object: row)
        wait(for: [failure], timeout: 8)
        row.tap()
        XCTAssertTrue(app.buttons["重新创建并发送"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["first message"].exists)
    }

    @MainActor
    func testJumpWorksAfterFastHistoryFlickWithoutKeyboard() throws {
        let app = XCUIApplication()
        app.launch()
        let session = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "outline-session-")).firstMatch
        guard session.waitForExistence(timeout: 20) else {
            throw XCTSkip("Requires a paired iPhone with scrollable history")
        }
        session.tap()
        let timeline = app.collectionViews["conversation-timeline"].firstMatch
        XCTAssertTrue(timeline.waitForExistence(timeout: 10))
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        let start = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        let end = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8))
        start.press(forDuration: 0.01, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0)
        let jump = app.buttons["conversation-jump-to-latest"]
        XCTAssertTrue(jump.exists, "The button must not wait for an idle-only presentation rule")
        jump.tap()
        assertLatestDocked(app.otherElements["conversation-latest-entry"].firstMatch,
            timeline: timeline, composer: app.otherElements["conversation-composer"].firstMatch)
        XCTAssertFalse(jump.exists)
        // XCTest may wait for quiescence between commands; a second-finger
        // tap DURING an active drag still requires explicit manual acceptance.
    }
    @MainActor
    func testHistoryReadingPositionSurvivesLeavingConversation() throws {
        let app = XCUIApplication()
        app.launch()
        let session = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "outline-session-")
        ).firstMatch
        guard session.waitForExistence(timeout: 20) else {
            throw XCTSkip("Requires a paired iPhone with scrollable conversation history")
        }
        session.tap()
        let back = try compactBack(in: app)
        let timeline = app.collectionViews["conversation-timeline"].firstMatch
        XCTAssertTrue(timeline.waitForExistence(timeout: 10))
        timeline.swipeDown()
        timeline.swipeDown()
        XCTAssertTrue(app.buttons["conversation-jump-to-latest"].waitForExistence(timeout: 5))
        let rows = app.otherElements.matching(NSPredicate(format: "identifier BEGINSWITH %@", "conversation-entry-"))
        let anchor = try XCTUnwrap(rows.allElementsBoundByIndex.first {
            $0.frame.intersects(timeline.frame) && $0.frame.minY >= timeline.frame.minY
        }, "Requires a visible historical row")
        let identity = anchor.identifier
        let relativeY = anchor.frame.minY - timeline.frame.minY
        back.tap()
        XCTAssertTrue(session.waitForExistence(timeout: 5))
        session.tap()
        let restored = app.otherElements[identity].firstMatch
        let matched = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            restored.exists && abs(restored.frame.minY - timeline.frame.minY - relativeY) < 8
        }, object: restored)
        XCTAssertEqual(XCTWaiter.wait(for: [matched], timeout: 10), .completed)
        XCTAssertTrue(app.buttons["conversation-jump-to-latest"].exists)
    }

    @MainActor
    func testHistoryDragShowsJumpAndConfirmedJumpHidesIt() throws {
        let app = XCUIApplication()
        app.launch()
        let session = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "outline-session-")
        ).firstMatch
        guard session.waitForExistence(timeout: 20) else {
            throw XCTSkip("Requires a paired device and a conversation with scrollable history")
        }
        session.tap()
        let timeline = app.collectionViews["conversation-timeline"].firstMatch
        XCTAssertTrue(timeline.waitForExistence(timeout: 10))
        let jump = app.buttons["conversation-jump-to-latest"]
        if jump.exists { jump.tap() }
        for _ in 0..<3 {
            timeline.swipeDown()
            XCTAssertTrue(jump.waitForExistence(timeout: 5), "History reading must show the jump control after deceleration")
            jump.tap()
            let hidden = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: jump)
            XCTAssertEqual(XCTWaiter.wait(for: [hidden], timeout: 5), .completed)
            assertLatestDocked(app.otherElements["conversation-latest-entry"].firstMatch,
                timeline: timeline, composer: app.otherElements["conversation-composer"].firstMatch)
        }
    }

    @MainActor
    func testLatestCardsRemainVisibleAndDockedAcrossKeyboardCycles() throws {
        let app = XCUIApplication()
        app.launch()
        let session = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "outline-session-")
        ).firstMatch
        guard session.waitForExistence(timeout: 20) else {
            throw XCTSkip("A paired test device with message history is required")
        }
        session.tap()
        _ = try compactBack(in: app)
        let timeline = app.collectionViews["conversation-timeline"].firstMatch
        let composer = app.otherElements["conversation-composer"].firstMatch
        let latest = app.otherElements["conversation-latest-entry"].firstMatch
        let input = app.descendants(matching: .any)["conversation-composer-input"].firstMatch
        XCTAssertTrue(timeline.waitForExistence(timeout: 10))
        XCTAssertTrue(latest.waitForExistence(timeout: 10), "Require a real message row, not a tail sentinel")
        for _ in 0..<10 {
            let jump = app.buttons["conversation-jump-to-latest"]
            if jump.exists { jump.tap() }
            input.tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
            assertLatestDocked(latest, timeline: timeline, composer: composer)
            timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.05)).tap()
            let hidden = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"),
                object: app.keyboards.firstMatch)
            XCTAssertEqual(XCTWaiter.wait(for: [hidden], timeout: 5), .completed)
            assertLatestDocked(latest, timeline: timeline, composer: composer)
            XCTAssertFalse(app.buttons["conversation-jump-to-latest"].exists,
                "Keyboard-only layout changes must not show a history jump control")
        }
    }

    @MainActor
    private func assertLatestDocked(_ latest: XCUIElement, timeline: XCUIElement, composer: XCUIElement,
                                    file: StaticString = #filePath, line: UInt = #line) {
        let docked = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            latest.exists && composer.exists && latest.frame.intersects(timeline.frame)
                && abs(latest.frame.maxY - composer.frame.minY) <= 60
        }, object: latest)
        XCTAssertEqual(XCTWaiter.wait(for: [docked], timeout: 5), .completed,
            "Real cards must remain visible; latest must be above composer, not mid-screen", file: file, line: line)
    }

    @MainActor
    func testCompactWorkbenchReusesConversationAndDetailPages() throws {
        let app = XCUIApplication()
        app.launch()

        let session = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "outline-session-")
        ).firstMatch
        guard session.waitForExistence(timeout: 20) else {
            throw XCTSkip("No independent session is available on this paired device")
        }
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        let tabs = app.tabBars["phone-tab-bar"]
        if phone { XCTAssertTrue(tabs.isHittable) }
        session.tap()
        let back = try compactBack(in: app)
        if phone {
            XCTAssertFalse(tabs.exists)
            XCTAssertTrue(app.buttons["conversation-task-title"].isHittable)
        }

        XCTAssertTrue(app.collectionViews["conversation-timeline"].waitForExistence(timeout: 10))
        let openDetail = app.buttons["conversation-open-detail"]
        XCTAssertTrue(openDetail.isHittable)
        openDetail.tap()
        let inspector = app.descendants(matching: .any)["conversation-detail-inspector"].firstMatch
        XCTAssertTrue(inspector.waitForExistence(timeout: 10))
        XCTAssertEqual(app.buttons.matching(identifier: "conversation-detail-back").count, 1)
        XCTAssertFalse(app.navigationBars.firstMatch.exists,
                       "Compact Detail must not show a second system back button")
        let detailSwipeStart = inspector.coordinate(withNormalizedOffset: CGVector(dx: 0.04, dy: 0.5))
        detailSwipeStart.press(forDuration: 0.05,
            thenDragTo: detailSwipeStart.withOffset(CGVector(dx: 120, dy: 0)))
        XCTAssertTrue(openDetail.waitForExistence(timeout: 5))

        back.tap()
        XCTAssertTrue(session.waitForExistence(timeout: 5))
        if phone { XCTAssertTrue(tabs.isHittable) }
        session.tap()
        XCTAssertTrue(openDetail.waitForExistence(timeout: 5),
                      "Opening the same Task again must return to its conversation")

        let timeline = app.collectionViews["conversation-timeline"].firstMatch
        let message = app.otherElements["conversation-message"].firstMatch
        if message.exists {
            XCTAssertGreaterThanOrEqual(message.frame.minX, timeline.frame.minX - 1)
            XCTAssertLessThanOrEqual(message.frame.maxX, timeline.frame.maxX + 1)
        }
        // Start away from screen edges to exercise the page-owned pan.
        let start = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.5))
        let end = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: end)
        XCTAssertTrue(app.buttons["conversation-detail-back"].waitForExistence(timeout: 5))
        app.buttons["conversation-detail-back"].tap()
        let backSwipeStart = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5))
        backSwipeStart.press(forDuration: 0.05,
            thenDragTo: backSwipeStart.withOffset(CGVector(dx: 120, dy: 0)), withVelocity: .fast, thenHoldForDuration: 0)
        XCTAssertTrue(session.waitForExistence(timeout: 5))
        if phone {
            XCTAssertEqual(app.tabBars.matching(identifier: "phone-tab-bar").count, 1)
            XCTAssertTrue(tabs.buttons["tab-0"].isSelected)
            XCTAssertTrue(app.descendants(matching: .any)["phone-device-selector"].firstMatch.isHittable)
        }
    }

    @MainActor
    func testWideWorkbenchKeepsDetailBesideConversation() throws {
        let app = XCUIApplication()
        app.launch()
        guard UIDevice.current.userInterfaceIdiom == .pad else { throw XCTSkip("iPad layout") }
        let tabs = app.tabBars["tablet-tab-bar"]
        XCTAssertTrue(tabs.waitForExistence(timeout: 20))
        if app.descendants(matching: .any)["compact-workspace"].firstMatch.exists {
            throw XCTSkip("This iPad window is using the compact page layout")
        }

        let session = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH %@", "outline-session-")
        ).firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 20))
        session.tap()

        let timeline = app.collectionViews["conversation-timeline"].firstMatch
        let inspector = app.descendants(matching: .any)["conversation-detail-inspector"].firstMatch
        XCTAssertTrue(timeline.waitForExistence(timeout: 20))
        XCTAssertLessThan(session.frame.maxX, timeline.frame.minX)
        XCTAssertLessThan(tabs.frame.maxX, timeline.frame.minX)
        XCTAssertTrue(tabs.buttons["tab-0"].isSelected)
        let detailButton = app.buttons["conversation-open-detail"]
        if detailButton.exists {
            detailButton.tap()
            XCTAssertTrue(inspector.waitForExistence(timeout: 5))
            app.buttons["完成"].tap()
            XCTAssertTrue(inspector.waitForNonExistence(timeout: 3))
            XCTAssertTrue(timeline.isHittable)
        } else {
            XCTAssertTrue(inspector.waitForExistence(timeout: 20))
            XCTAssertLessThan(timeline.frame.maxX, inspector.frame.minX)
        }
    }

    @MainActor
    func testTabletTabsStayAtBottomOfOutlineAndReturnToScrolledList() throws {
        guard UIDevice.current.userInterfaceIdiom == .pad else { throw XCTSkip("iPad layout") }
        let app = launchOutline(deviceRows: true, workbench: true)
        let bar = app.tabBars["tablet-tab-bar"]
        let outline = app.scrollViews["project-outline-scroll"]
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        XCTAssertFalse(app.otherElements["navigation-rail"].exists)
        XCTAssertFalse(app.buttons["navigation-rail-toggle"].exists)
        XCTAssertTrue(app.buttons["workbench-account"].isHittable)
        assertTabletDeviceButton(in: app, beside: bar)
        XCTAssertFalse(app.descendants(matching: .any)["phone-device-selector"].firstMatch.exists)
        let initial = bar.frame
        let devices = app.buttons["project-outline-devices"]
        let initialDevice = devices.frame
        XCTAssertEqual(outline.frame.minX, app.windows.firstMatch.frame.minX, accuracy: 1)
        XCTAssertEqual(initial.union(initialDevice).midX, outline.frame.midX, accuracy: 1)
        XCTAssertGreaterThanOrEqual(initial.minX, outline.frame.minX)
        XCTAssertLessThanOrEqual(initialDevice.maxX, outline.frame.maxX)
        XCTAssertLessThanOrEqual(app.windows.firstMatch.frame.maxY - initial.maxY, 64)
        if !app.descendants(matching: .any)["compact-workspace"].firstMatch.exists {
            XCTAssertGreaterThanOrEqual(outline.frame.width, 294)
            XCTAssertLessThanOrEqual(outline.frame.width, 368)
        }
        var trailing = initial.minX
        for id in ["tab-0", "tab-1", "tab-2", "tab-4", "navigation-settings"] {
            let button = bar.buttons[id]
            XCTAssertTrue(button.isHittable, id)
            XCTAssertGreaterThanOrEqual(button.frame.width, 44)
            XCTAssertGreaterThanOrEqual(button.frame.height, 44)
            XCTAssertEqual(button.frame.midY, initial.midY, accuracy: 1)
            XCTAssertGreaterThanOrEqual(button.frame.minX, trailing - 1)
            trailing = button.frame.maxX
        }
        XCTAssertTrue(bar.buttons["tab-0"].isSelected)
        // All 36 fixture projects have identical timestamps. Use their insertion order.
        app.buttons["project-outline-more"].tap()
        let standard = app.buttons["默认顺序"]
        XCTAssertTrue(standard.waitForExistence(timeout: 3))
        standard.tap()
        XCTAssertTrue(standard.waitForNonExistence(timeout: 3))
        let last = app.buttons["project-header-project:device-36"]
        for _ in 0..<10 {
            if last.exists && last.isHittable && last.frame.maxY <= initial.minY { break }
            outline.swipeUp()
        }
        XCTAssertTrue(last.isHittable)
        XCTAssertLessThanOrEqual(last.frame.maxY, initial.minY)
        XCTAssertEqual(bar.frame, initial)
        XCTAssertEqual(devices.frame, initialDevice)
        let before = last.frame.minY
        bar.buttons["navigation-settings"].tap()
        XCTAssertTrue(outline.waitForNonExistence(timeout: 3))
        XCTAssertTrue(bar.buttons["navigation-settings"].isSelected)
        assertTabletDeviceButton(in: app, beside: bar)
        bar.buttons["tab-0"].tap()
        XCTAssertTrue(outline.waitForExistence(timeout: 3))
        XCTAssertEqual(app.tabBars.matching(identifier: "tablet-tab-bar").count, 1)
        XCTAssertEqual(bar.frame, initial)
        XCTAssertEqual(devices.frame, initialDevice)
        XCTAssertEqual(last.frame.minY, before, accuracy: 1)
        XCTAssertTrue(last.isHittable)
    }

    @MainActor
    func testTabletCreationKeepsOneTabBarAndRestoresItsListPosition() throws {
        guard UIDevice.current.userInterfaceIdiom == .pad else { throw XCTSkip("iPad layout") }
        let app = launchOutline(workbench: true)
        let bar = app.tabBars["tablet-tab-bar"]
        let frame = bar.frame
        let create = app.buttons["project-outline-create"]
        create.tap()
        XCTAssertTrue(app.staticTexts["conversation-creation-title"].waitForExistence(timeout: 3))
        XCTAssertEqual(app.tabBars.matching(identifier: "tablet-tab-bar").count, 1)
        XCTAssertTrue(bar.buttons["navigation-settings"].isHittable)
        assertTabletDeviceButton(in: app, beside: bar)
        app.buttons["返回"].tap()
        XCTAssertTrue(create.waitForExistence(timeout: 3))
        XCTAssertEqual(bar.frame, frame)
    }

    @MainActor
    func testPairedDeviceOpensTaskConversation() throws {
        let app = XCUIApplication()
        app.launch()
        let tablet = UIDevice.current.userInterfaceIdiom == .pad
        let bar = app.tabBars[tablet ? "tablet-tab-bar" : "phone-tab-bar"]
        let settings = bar.buttons[tablet ? "navigation-settings" : "tab-5"]
        XCTAssertTrue(settings.waitForExistence(timeout: 20))
        XCTAssertFalse(app.buttons["workspace-settings"].exists)
        XCTAssertFalse(app.navigationBars["工作台"].exists)
        XCTAssertTrue(bar.buttons["tab-0"].isSelected)
        settings.tap()
        XCTAssertTrue(app.scrollViews["project-outline-scroll"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(settings.isSelected)
        bar.buttons["tab-0"].tap()
        XCTAssertTrue(app.scrollViews["project-outline-scroll"].waitForExistence(timeout: 5))

        let row = app.staticTexts["iOSiPadOS开发"].firstMatch
        for _ in 0..<20 {
            if row.exists && row.isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(row.exists && row.isHittable, "Target Task must be visible")
        row.tap()
        let message = app.otherElements["conversation-message"].firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 20),
                      "Tapping an active Task must load its messages.\n\(app.debugDescription)")
        message.press(forDuration: 0.8)
        XCTAssertTrue(app.buttons["复制消息"].waitForExistence(timeout: 3))
        let selectText = app.buttons["选择文本"]
        XCTAssertTrue(selectText.exists)
        selectText.tap()
        let input = app.descendants(matching: .any)["conversation-composer-input"].firstMatch
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertTrue(input.isHittable)
        input.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        if tablet {
            XCTAssertTrue(bar.buttons["tab-0"].isHittable)
            XCTAssertLessThanOrEqual(bar.frame.maxY, app.keyboards.firstMatch.frame.minY)
        } else {
            XCTAssertFalse(bar.exists, "Compact phone navigation stays with the list")
        }
        let send = app.buttons["conversation-composer-send"]
        let stop = app.buttons["conversation-stop"]
        XCTAssertNotEqual(send.exists, stop.exists, "There is a single primary action")
        let primary = stop.exists ? stop : send
        let mic = app.buttons["conversation-composer-voice"]
        let plus = app.descendants(matching: .any)["composer.more-actions"].firstMatch
        XCTAssertTrue(plus.exists)
        XCTAssertTrue(mic.exists)
        XCTAssertGreaterThanOrEqual(plus.frame.midX, input.frame.maxX)
        XCTAssertLessThan(plus.frame.midY, primary.frame.minY)
        XCTAssertGreaterThanOrEqual(primary.frame.minY, input.frame.maxY)
        XCTAssertLessThanOrEqual(mic.frame.maxX, primary.frame.minX)
        XCTAssertEqual(mic.frame.midY, primary.frame.midY, accuracy: 1)
        let model = app.buttons["conversation-composer-model"]
        if model.exists {
            XCTAssertLessThanOrEqual(model.frame.maxX, mic.frame.minX)
            XCTAssertEqual(model.frame.midY, primary.frame.midY, accuracy: 1)
        }
        let superMode = app.descendants(matching: .any)["composer.superMode"].firstMatch
        let nextControl = model.exists ? model : mic
        if superMode.exists {
            XCTAssertLessThanOrEqual(superMode.frame.maxX, nextControl.frame.minX)
            XCTAssertEqual(superMode.frame.midY, primary.frame.midY, accuracy: 1)
        }
        let status = app.descendants(matching: .any)["conversation-execution-state"].firstMatch
        if status.exists {
            XCTAssertLessThan(status.frame.maxY, input.frame.minY)
        }
        let context = app.descendants(matching: .any)["conversation-usage-context"].firstMatch
        let quota = app.buttons["conversation-usage-quota"].firstMatch
        let firstControl = superMode.exists ? superMode : nextControl
        for item in [context, quota] where item.exists {
            XCTAssertEqual(item.frame.midY, mic.frame.midY, accuracy: 1)
            XCTAssertLessThanOrEqual(item.frame.maxX, firstControl.frame.minX)
        }
        if context.exists && quota.exists {
            XCTAssertLessThanOrEqual(context.frame.maxX, quota.frame.minX)
        }
        XCTAssertTrue(input.isHittable, "Composer must remain visible above the keyboard")
        XCTAssertLessThanOrEqual(input.frame.maxY, app.keyboards.firstMatch.frame.minY)
        XCTAssertFalse(app.buttons["刷新消息"].exists)
        XCTAssertFalse(app.buttons["workspace-refresh"].exists)
        XCTAssertFalse(app.buttons["workspace-load-more"].exists)
        XCTAssertFalse(app.buttons["最新消息"].exists)
        XCTAssertFalse(app.buttons["加载更早消息"].exists)
        XCTAssertFalse(app.buttons["workspace-toggle-sidebar"].exists)
        for systemSidebarLabel in ["显示边栏", "隐藏边栏", "Show Sidebar", "Hide Sidebar", "Toggle Sidebar"] {
            XCTAssertFalse(app.buttons[systemSidebarLabel].exists,
                           "NavigationSplitView must not inject its system sidebar toggle")
        }
        // The stop control is intentionally conditional: it only exists while the
        // displayed session is actively running and can be interrupted.
        // The removed toolbar must not be required to dismiss the keyboard.
        app.collectionViews["conversation-timeline"].firstMatch
            .coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.05)).tap()
        let dismissed = NSPredicate(format: "exists == false")
        expectation(for: dismissed, evaluatedWith: app.keyboards.firstMatch)
        waitForExpectations(timeout: 5)
        XCTAssertTrue(input.isHittable)
    }
}
