import Foundation
import Testing
import CorptieClientCore
#if os(macOS)
import AppKit
import CorptieConversation
import SwiftUI
#endif
@testable import CorptieMobileState

@Suite(.serialized) @MainActor
struct PadControlTests {
    @Test func appLanguageOverridesRegionAndKeepsMatchingLocale() {
        let british = Locale(identifier: "en_GB")
        let chinese = Locale(identifier: "zh-Hans")
        #expect(PadControlPresentation.appLocale(preferred: "zh-Hans", current: british) == chinese)
        #expect(PadControlPresentation.appLocale(preferred: "en", current: chinese) == Locale(identifier: "en"))
        #expect(PadControlPresentation.appLocale(preferred: "en", current: british) == british)
        #expect(PadControlPresentation.appLocale(preferred: nil, current: british) == british)
    }

    @Test func mobileControlsHaveBothLocalizations() throws {
        func labels(_ language: String) throws -> [String: String] {
            let url = try #require(Bundle.module.url(forResource: "Localizable", withExtension: "strings",
                                                     subdirectory: nil, localization: language))
            let table = try PropertyListSerialization.propertyList(from: Data(contentsOf: url), format: nil)
            return try #require(table as? [String: String])
        }
        let english = try labels("en")
        let chinese = try labels("zh-Hans")
        #expect(Set(english.keys) == Set(chinese.keys))
        #expect(PadTab.allCases.compactMap { english[$0.titleKey] } == [
            "Workbench", "Automations", "Worktree", "Resources", "Settings"
        ])
        #expect(PadTab.allCases.compactMap { chinese[$0.titleKey] } == [
            "工作台", "自动化任务", "Worktree", "资源管理", "设置"
        ])
        for key in PadSettingsTab.allCases.map(\.titleKey) + ["归档", "取消", "删除", "全部收起", "新建 BOT", "创建位置", "已选 %lld 项"] {
            #expect(english[key]?.isEmpty == false)
            #expect(chinese[key] == key)
            if key == "BOT" { #expect(english[key] == "BOT") }
            else { #expect(english[key] != chinese[key]) }
        }
        #expect(PadControlPresentation.status("paused") == PadL10n("已暂停"))
        #expect(PadControlPresentation.status("custom") == "custom")
        #expect(english["Send an instruction"] == "Type some text")
        #expect(chinese["Send an instruction"] == "输入一些文字")
    }

    @Test func phoneAgendaGroupsOnlyConfirmedRunTimesInLocalTime() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try #require(TimeZone(identifier: "Asia/Shanghai"))
        let items = try JSONDecoder().decode([ClientControlItem].self, from: Data("""
        [
          {"id":"later","name":"A","status":"active","scheduleType":"interval","nextRunAt":"2026-12-19T06:00:00Z"},
          {"id":"earlier","name":"B","status":"active","scheduleType":"once","nextRunAt":"2026-12-18T16:30:00Z","lastRunStatus":"failed"},
          {"id":"pause","name":"C","status":"paused","nextRunAt":"2026-12-19T06:00:00Z"},
          {"id":"condition","name":"D","status":"active","scheduleType":"condition","nextRunAt":"2026-12-19T09:00:00Z"},
          {"id":"exit","name":"E","status":"active","scheduleType":"processExit"},
          {"id":"invalid","name":"F","status":"active","nextRunAt":"invalid"},
          {"id":"ended","name":"G","status":"completed","nextRunAt":"2026-12-19T06:00:00Z"}
        ]
        """.utf8))
        let agenda = PhoneAutomationAgenda(items, calendar: calendar)
        #expect(agenda.dates.count == 1)
        let day = try #require(agenda.dates.first)
        #expect(calendar.component(.day, from: day) == 19)
        #expect(agenda.scheduled[day]?.map(\.id) == ["earlier", "later"])
        #expect(agenda.scheduled[day]?.first?.lastRunFailed == true)
        #expect(agenda.paused.map(\.id) == ["pause"])
        #expect(agenda.waiting.map(\.id) == ["condition", "exit", "invalid"])
        #expect(agenda.other.map(\.id) == ["ended"])
        #expect(PhoneAutomationAgenda([]).dates.isEmpty)
    }

    @Test func phoneSettingsKeepAllDestinationsAndExistingTabletGroups() {
        let tabs = PadSettingsGroup.allCases.flatMap(\.phoneTabs)
        #expect(tabs.count == PadSettingsTab.allCases.count)
        #expect(Set(tabs) == Set(PadSettingsTab.allCases))
        #expect(PadSettingsGroup.management.phoneTabs.contains(.provider))
        #expect(PadSettingsGroup.management.phoneTabs == [.roles, .provider, .tokenUsage, .memory, .archivedSessions])
        #expect(PadSettingsGroup.preferences.tabs.contains(.provider))
    }
    @Test func shortcutFollowsSessionSelectionAndCanOpenATaskBeyondTheManagementPage() throws {
        let workspace = PadWorkspace()
        workspace.sessions = try JSONDecoder().decode([ClientSession].self, from: Data("""
        [{"id":"s1","logicalSessionId":"logical:1","title":"One","executionStatus":"complete",
          "activeScheduledTaskCount":2,"updatedAt":"now"},
         {"id":"s2","title":"Two","executionStatus":"complete","updatedAt":"now"}]
        """.utf8))
        workspace.rebuildGroups()
        #expect(workspace.detailSession("s1")?.activeScheduledTaskCount == 2)
        #expect(workspace.detailSession("s2")?.activeScheduledTaskCount == 0)
        let store = PadControlStore()
        let item = try JSONDecoder().decode(ClientControlItem.self, from: Data(
            #"{"id":"scheduled:z","logicalSessionId":"logical:1","name":"检查","status":"active"}"#.utf8))
        let page = try JSONDecoder().decode(ClientControlUpdate.self, from: Data(
            #"{"kind":"automations","items":[{"id":"scheduled:a","name":"First"}],"nextCursor":"more"}"#.utf8))
        store.apply([.automations: page])
        #expect(store.selectAutomation(id: item.id, preview: item) == .automations)
        #expect(store.routes[.automations]?.id == item.id)
        #expect(store.visibleItems(.automations).map(\.id) == ["scheduled:z", "scheduled:a"])
        #expect(store.items[.automations]?.map(\.id) == ["scheduled:a"])
        #expect(store.cursors[.automations] == "more")
        store.items[.automations]?.append(item)
        #expect(store.visibleItems(.automations).map(\.id) == ["scheduled:a", "scheduled:z"])
        store.apply([.automations: try JSONDecoder().decode(ClientControlUpdate.self, from:
            Data(#"{"kind":"automations","items":[]}"#.utf8))])
        #expect(store.visibleItems(.automations).isEmpty)
    }

    @Test func inspectorScheduleRoutesToExactAutomationAndPreservesOtherTabs() throws {
        let store = PadControlStore()
        let other = PadControlSelection(kind: .roles, id: "agent:keep")
        store.routes[.settings] = other
        let task = try JSONDecoder().decode(ClientInspectorValue.self, from:
            Data(#"{"automationId":"scheduled:one","logicalSessionId":"logical:target","name":"检查"}"#.utf8))
        let id = try #require(PadControlPresentation.automationID(task))
        #expect(store.selectAutomation(id: id) == .automations)
        #expect(store.selections[.automations] == "scheduled:one")
        #expect(store.routes[.automations] == PadControlSelection(kind: .automations, id: "scheduled:one"))
        #expect(store.routes[.settings] == other)
        #expect(store.automationNavigationRevision == 1)
        #expect(store.selectAutomation(id: id) == .automations)
        #expect(store.automationNavigationRevision == 2)
        #expect(store.selectAutomation(id: " ") == nil)
        #expect(store.automationNavigationRevision == 2)
        #expect(store.selections[.automations] == "scheduled:one")
        #expect(PadControlPresentation.automationID(.null) == nil)
        let retired = try JSONDecoder().decode(ClientInspectorValue.self, from:
            Data(#"{"taskId":"scheduled:one","workerSessionId":"logical:target"}"#.utf8))
        #expect(PadControlPresentation.automationID(retired) == nil)
    }

    @Test func scheduleDatesUseLocalZoneForFractionalUTCAndOffsetTimestamps() throws {
        let shanghai = try #require(TimeZone(identifier: "Asia/Shanghai"))
        let losAngeles = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let locale = Locale(identifier: "en_US_POSIX")
        let utc = "2026-10-10T00:30:00.123Z"
        let equivalent = "2026-10-10T08:30:00.123+08:00"
        let instant = try #require(ConversationTimestampText.date(from: utc))
        let expected = instant.formatted(Date.FormatStyle(date: .abbreviated, time: .standard,
            locale: locale, timeZone: shanghai))
        #expect(PadControlPresentation.date(utc, timeZone: shanghai, locale: locale) == expected)
        #expect(PadControlPresentation.date(equivalent, timeZone: shanghai, locale: locale) == expected)
        #expect(PadControlPresentation.date(utc, timeZone: losAngeles, locale: locale)
            != PadControlPresentation.date(utc, timeZone: shanghai, locale: locale))
        #expect(PadControlPresentation.date("2026-10-10T00:30:00Z", timeZone: shanghai, locale: locale)
            == expected)
        #expect(PadControlPresentation.date("bad timestamp") == PadL10n("时间不可用"))
        #expect(PadControlPresentation.date(utc) == instant.formatted(
            Date.FormatStyle(date: .abbreviated, time: .standard,
                locale: .autoupdatingCurrent, timeZone: .autoupdatingCurrent)))
    }

    @Test func inspectorScheduleButtonIsWiredOnBothWorkspaceLayouts() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources")
        let inspector = try String(contentsOf: sources.appendingPathComponent("PadInspectorResources.swift"), encoding: .utf8)
        #expect(inspector.contains("if let id { onOpenAutomation(id) }"))
        #expect(inspector.contains("PadControlPresentation.date(time)"))
        let workspace = try String(contentsOf: sources.appendingPathComponent("CorptieMobileApp.swift"), encoding: .utf8)
        for entry in ["inspector(current, id)", "inspector(source, id)", "conversation(current, id, compact: false, inspectorButton: !layout.showsDetails)",
                      "conversation(source, id, compact: true)", "onOpenAutomation: { automation(source, $0, nil) }",
                      "automation(source, $0.id, $0)", "source.controls.selectAutomation(id: id, preview: preview)",
                      "openScheduledTask: openScheduledTask"] {
            #expect(workspace.contains(entry))
        }
        let control = try String(contentsOf: sources.appendingPathComponent("PadControlView.swift"), encoding: .utf8)
        #expect(control.contains("NavigationSplitView(preferredCompactColumn: $preferredCompactColumn)"))
        #expect(control.contains("proxy.scrollTo(route, anchor: .center)"))
    }

    @Test func projectOutlineUsesTheSharedPlatformToolbar() throws {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources/PadProjectOutline.swift")
        let source = try String(contentsOf: url, encoding: .utf8)
        #expect(source.contains("WorkbenchActionRow(openSearch: openSearch, searching: isSearching)"))
        #expect(source.contains("searchInMenu ? nil : { beginSearch() }"))
        #expect(source.contains("if searchInMenu {"))
        #expect(source.contains("if isSearching { searchEditor.padding(.leading, 4) }"))
        let toolbar = try #require(source.components(separatedBy: "private var outlineToolbar:").dropFirst().first)
            .components(separatedBy: "private var tabletIdentity:")[0]
        let statusLine = try #require(toolbar.range(of: "PadPrimaryConnectionNotice("))
        let phone = try #require(toolbar.range(of: "phoneToolbar"))
        let tablet = try #require(toolbar.range(of: "tabletToolbar"))
        let status = try #require(toolbar.range(of: "PadOfflineConnectionRow("))
        #expect(statusLine.upperBound < phone.lowerBound && statusLine.upperBound < tablet.lowerBound)
        #expect(source.components(separatedBy: "PadPrimaryConnectionNotice(").count == 2)
        #expect(phone.upperBound < status.lowerBound && tablet.upperBound < status.lowerBound)
        #expect(!source.contains("PadWorkspaceDeviceButton("))
        #expect(!source.contains("PadTabletDeviceButton("))
        let shell = try String(contentsOf: url.deletingLastPathComponent()
            .appendingPathComponent("PadAppShell.swift"), encoding: .utf8)
        #expect(shell.contains("PadBottomControls(tabs: tabs)"))
        #expect(shell.components(separatedBy: "PadWorkspaceDeviceButton(").count == 2)
        #expect(shell.components(separatedBy: "PadMobileBottomBar(").count == 2)
        #expect(shell.contains("!navigation.workbench.compactPath.isEmpty"))
        #expect(shell.components(separatedBy: "PadWindowFeedback(").count == 2)
        #expect(!shell.contains("PadOperationBanner("))
        #expect(source.contains("style: .workbench"))
        #expect(!source.contains("PadOutlineToolbarControlStyle"))
    }

    @Test func outlineOptionsAreIndependentOfHiddenTabsAndCreationTargets() throws {
        let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources")
        let outline = try String(contentsOf: sources.appendingPathComponent("PadProjectOutline.swift"), encoding: .utf8)
        let start = try #require(outline.range(of: "private var phoneToolbar:"))
        let end = try #require(outline.range(of: "private var chatGroup:"))
        let controls = outline[start.lowerBound..<end.lowerBound]
        #expect(controls.contains(#"Picker("视图", selection: $viewMode)"#))
        #expect(controls.contains(#"Picker("排序方式", selection: $sortRaw)"#))
        #expect(controls.contains("openCreation("))
        for item in ["新建项目", "新建聊天", "新建会话", "更多功能", "hostChoices", "openTab"] {
            #expect(!controls.contains(item))
        }
        let shell = try String(contentsOf: sources.appendingPathComponent("PadAppShell.swift"), encoding: .utf8)
        #expect(!shell.contains("unpinnedTabs:"))
        #expect(!shell.contains("工作台「更多」"))
    }

    #if os(macOS)
    @Test func compactFeedbackKeepsTheResumeRowHeightAcrossStatesAndWidths() throws {
        _ = NSApplication.shared
        let longTitle = String(repeating: "长会话标题", count: 10)
        let success = OperationNotificationEvent(category: .worktree, outcome: .succeeded, name: "已清理 3 个任务会话")
        let review = OperationNotificationEvent(category: .worktree, outcome: .unconfirmed, name: longTitle)
        let scenarios: [(String?, OperationNotificationEvent?)] = [
            (longTitle, nil), (longTitle, success), (longTitle, review), (nil, review)
        ]
        for (title, event) in scenarios {
            for width: CGFloat in [288, 361] {
                for scheme in [ColorScheme.light, .dark] {
                    let row = PadFeedbackRow(title: title, active: event != nil, resume: {}) {
                        if let event {
                            PadOperationFeedback(event: event, title: event.feedbackText(hidingDetails: false), open: {})
                        }
                    }
                    .environment(\.colorScheme, scheme)
                    let renderer = ImageRenderer(content: row)
                    renderer.proposedSize = .init(width: width, height: nil)
                    let image = try #require(renderer.cgImage)
                    #expect(image.width == Int(width))
                    #expect(image.height == 44)
                }
            }
        }
        #expect(PadFeedbackMetrics.inset == 56)
    }

    @Test func notificationBellShowsUnreadDotWithoutResizingInEitherAppearance() throws {
        _ = NSApplication.shared
        for (phone, density) in [(true, PlatformProjectOutlineToolbarDensity.regular),
                                 (false, .regular), (false, .compact)] {
            let side = density.controlSize
            for scheme in [ColorScheme.light, .dark] {
                for unread in [false, true] {
                    let bell = PadOutlineNotificationButton(isPhone: phone, hasUnread: { unread }, open: {})
                        .buttonStyle(.corptieInline)
                        .platformProjectOutlineToolbarDensity(density)
                        .environment(\.layoutDirection, .leftToRight)
                        .environment(\.colorScheme, scheme)
                    let renderer = ImageRenderer(content: bell)
                    renderer.proposedSize = ProposedViewSize(width: side, height: side)
                    let image = try #require(renderer.cgImage)
                    #expect(image.width == Int(side) && image.height == Int(side))
                    let bitmap = NSBitmapImageRep(cgImage: image)
                    let dot = try #require(bitmap.colorAt(x: image.width - 7, y: 7)?.usingColorSpace(.sRGB))
                    let red = dot.alphaComponent > 0.9 && dot.redComponent > dot.greenComponent + 0.3
                    #expect(red == unread)
                }
            }
        }
    }

    @Test func workbenchActionsFitTheMinimumTabletColumnInBothAppearances() throws {
        _ = NSApplication.shared
        for width in [PadWorkspaceLayoutPolicy.outlineWidth, 349, 350, 368, 502] {
            for scheme in [ColorScheme.light, .dark] {
                let search: (() -> Void)? = width < 350 ? nil : {}
                let row = HStack(spacing: 0) {
                    AccountIdentityLabel(signedIn: false, style: .workbench)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .padding(.leading, 4)
                    WorkbenchActionRow(openSearch: search, searching: false) {
                        PadOutlineNotificationButton(isPhone: false, hasUnread: { true }, open: {})
                            .buttonStyle(.corptieShaped)
                    } options: {
                        Image(systemName: "ellipsis")
                    } creation: {
                        WorkbenchActionGlyph.plus
                    }
                }
                .padding(.horizontal, 10).padding(.vertical, 8)
                .environment(\.colorScheme, scheme)
                let renderer = ImageRenderer(content: row)
                renderer.proposedSize = .init(width: width, height: nil)
                let image = try #require(renderer.cgImage)
                #expect(image.width == Int(width) && image.height == 60)
            }
        }
    }

    @Test func bottomTabsFitBothTabletWidthsAndKeepPhoneHeight() throws {
        _ = NSApplication.shared
        for scheme in [ColorScheme.light, .dark] {
            for tabs in [PadTab.allCases, [.workspace, .settings]] {
                for (phone, width, height) in [(false, 294, 64), (false, 320, 64), (false, 368, 64), (true, 375, 60)] {
                    let tabsView = PadBottomTabBar(selection: .constant(.workspace), tabs: tabs, isPhone: phone)
                    let bar = PadBottomControls(tabs: tabsView) {
                        GlobalDeviceSelector(devices: [GlobalDeviceOption(id: "mac", name: String(repeating: "Mac", count: 50))],
                                             selection: .constant(nil),
                                             diameter: phone ? PadBottomTabBar.phoneHeight : PadBottomTabBar.tabletHeight,
                                             manageDevices: {})
                    }
                    let renderer = ImageRenderer(content: bar.environment(\.colorScheme, scheme))
                    renderer.proposedSize = .init(width: CGFloat(width), height: nil)
                    let image = try #require(renderer.cgImage)
                    #expect(image.height == height)
                    #expect(image.width == (phone ? width : min(width, tabs.count * 64 + 70)))
                }
                let phone = PadBottomTabBar(selection: .constant(.workspace), tabs: tabs, isPhone: true)
                let renderer = ImageRenderer(content: phone.environment(\.colorScheme, scheme))
                renderer.proposedSize = .init(width: 273, height: nil)
                let image = try #require(renderer.cgImage)
                #expect(image.width == 273 && image.height == 60)
            }
        }
    }

    @Test func offlineRowReservesSpaceBelowActionsAtNarrowWidths() throws {
        _ = NSApplication.shared
        for width in [274, 288, 361] {
            for (restoring, readOnly) in [(true, true), (false, true), (false, false)] {
                let row = PadOfflineConnectionRow(restoring: restoring, readOnly: readOnly, connect: {})
                for size in [DynamicTypeSize.large, .accessibility3] {
                    let renderer = ImageRenderer(content: row.environment(\.dynamicTypeSize, size))
                    renderer.proposedSize = .init(width: CGFloat(width), height: nil)
                    let image = try #require(renderer.cgImage)
                    #expect(image.width == width)
                    #expect(image.height >= 44)
                }
            }
        }
    }

    @Test func offlineBottomControlsKeepOnlineDevicePositionWithoutShowingTabs() throws {
        _ = NSApplication.shared
        for (phone, width, height) in [(false, 294, 64), (false, 368, 64), (true, 320, 60), (true, 393, 60)] {
            let side = phone ? PadBottomTabBar.phoneHeight : PadBottomTabBar.tabletHeight
            for visible in [false, true] {
                let tabs = PadBottomTabBar(selection: .constant(.workspace), tabs: PadTab.allCases,
                                           isPhone: phone, showsTabs: visible)
                let bar = PadBottomControls(tabs: tabs) {
                    // Use an opaque marker for the selector's hit area. The
                    // system label color can be translucent on the Mac host.
                    Color.black.frame(width: side, height: side)
                }
                let renderer = ImageRenderer(content: bar.frame(width: CGFloat(width)))
                let image = try #require(renderer.cgImage)
                #expect(image.width == width)
                #expect(image.height == height)
                let bitmap = NSBitmapImageRep(cgImage: image)
                let trailing = width - (phone ? 16 : 6)
                let leading = trailing - Int(side)
                for x in [leading, leading + Int(side / 2), trailing - 1] {
                    let device = try #require(bitmap.colorAt(x: x, y: height / 2))
                    #expect(device.alphaComponent > 0.9, "width \(width), visible \(visible), x \(x)")
                }
                let margin = try #require(bitmap.colorAt(x: trailing, y: height / 2))
                #expect(margin.alphaComponent == 0, "width \(width), visible \(visible)")
                if !visible {
                    let tab = try #require(bitmap.colorAt(x: 40, y: height / 2))
                    #expect(tab.alphaComponent == 0)
                }
            }
        }
        for (phone, bottom, height) in [(false, 0, 64), (true, 0, 68), (true, 21, 61), (true, 34, 48)] {
            let inset = PadBottomBarInset(isPhone: phone, bottomSafeArea: CGFloat(bottom), keyboardVisible: false)
            let image = try #require(ImageRenderer(content: inset.frame(width: 320)).cgImage)
            #expect(image.height == height)
        }
    }

    @Test func bottomTabsRouteEveryVisibleButtonInTheNarrowestTabletList() throws {
        _ = NSApplication.shared
        let width = PadWorkspaceLayoutPolicy.outlineWidth
        var selection = PadTab.workspace
        var deviceTaps = 0
        let tabs = PadBottomTabBar(selection: Binding(get: { selection }, set: { selection = $0 }),
                                   tabs: PadTab.allCases, isPhone: false)
        var bar = PadBottomControls(tabs: tabs) {
            Button { deviceTaps += 1 } label: {
                Image(systemName: "desktopcomputer")
                    .frame(width: PadBottomTabBar.tabletHeight, height: PadBottomTabBar.tabletHeight)
                    .contentShape(Circle())
            }
            .buttonStyle(.corptieCircle)
        }
        let host = NSHostingView(rootView: bar.environment(\.layoutDirection, .leftToRight))
        let window = NSWindow(contentRect: .init(x: -10_000, y: 0, width: width, height: 64),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        func click(_ x: CGFloat) throws {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try #require(NSEvent.mouseEvent(with: type, location: .init(x: x, y: 32),
                    modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
                    pressure: type == .leftMouseUp ? 0 : 1))
                window.sendEvent(event)
            }
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
        }
        for index in [1, 2, 3, 4, 0] {
            try click(8 + (CGFloat(index) + 0.5) * 44)
            #expect(selection == PadTab.allCases[index])
        }
        #expect(deviceTaps == 0)
        try click(width - 30)
        #expect(deviceTaps == 1)
        #expect(selection == .workspace)
        bar.tabs.showsTabs = false
        host.rootView = bar.environment(\.layoutDirection, .leftToRight)
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        try click(8 + 1.5 * 44)
        #expect(selection == .workspace)
        try click(width - 30)
        #expect(deviceTaps == 2)
    }

    @Test func botHeaderKeepsBothIconsVisibleAndDimsOnlyCollapse() throws {
        _ = NSApplication.shared
        for width in [226, 361] {
            for scheme in [ColorScheme.light, .dark] {
                for size in [DynamicTypeSize.large, .accessibility3] {
                    for (expanded, searching, anyOpen) in [(true, false, true), (true, false, false),
                                                           (false, false, true), (true, true, true)] {
                        let header = PadBotSectionHeader(expanded: expanded, searching: searching,
                            hasUnread: { true }, canCollapse: { anyOpen }, toggle: {}, collapse: {}, create: {},
                            canCreateChat: { true }, createChat: {})
                            .environment(\.layoutDirection, .leftToRight)
                            .environment(\.colorScheme, scheme)
                            .dynamicTypeSize(size)
                        let renderer = ImageRenderer(content: header)
                        renderer.proposedSize = .init(width: CGFloat(width), height: nil)
                        let image = try #require(renderer.cgImage)
                        #expect(image.width == width && image.height >= 44)
                        let bitmap = NSBitmapImageRep(cgImage: image)
                        func peakAlpha(center: Int) -> CGFloat {
                            var alpha: CGFloat = 0
                            for y in (image.height / 2 - 15)..<(image.height / 2 + 15) {
                                for x in (center - 15)..<(center + 15) {
                                    alpha = max(alpha, bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0)
                                }
                            }
                            return alpha
                        }
                        let collapse = peakAlpha(center: width - 66)
                        let create = peakAlpha(center: width - 22)
                        #expect(create > 0.7 && collapse > 0)
                        #expect((collapse > 0.6) == (expanded && !searching && anyOpen))
                    }
                }
            }
        }
    }

    @Test func botHeaderSeparatesDisclosureCollapseAndCreationHitAreas() throws {
        _ = NSApplication.shared
        for width in [CGFloat(226), 361] {
            var actions: [String] = []
            func header(canCollapse: Bool) -> some View {
                PadBotSectionHeader(expanded: true, searching: false, hasUnread: { false },
                    canCollapse: { canCollapse }, toggle: { actions.append("toggle") },
                    collapse: { actions.append("collapse") }, create: { actions.append("create") },
                    canCreateChat: { true }, createChat: { actions.append("chat") })
                    .frame(width: width)
                    .environment(\.layoutDirection, .leftToRight)
            }
            let host = NSHostingView(rootView: header(canCollapse: true))
            let window = NSWindow(contentRect: .init(x: -10_000, y: 0, width: width, height: 44),
                styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            window.orderBack(nil)
            defer { window.orderOut(nil); window.contentView = nil }
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            func click(fromRight offset: CGFloat) throws {
                for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                    let event = try #require(NSEvent.mouseEvent(with: type, location: .init(x: width - offset, y: 22),
                        modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                        windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
                        pressure: type == .leftMouseUp ? 0 : 1))
                    window.sendEvent(event)
                    RunLoop.main.run(until: Date().addingTimeInterval(0.03))
                }
            }
            for offset in [92, 85, 47, 41, 3] { try click(fromRight: CGFloat(offset)) }
            #expect(actions == ["toggle", "collapse", "collapse", "create", "create"])
            actions.removeAll()
            host.rootView = header(canCollapse: false)
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            try click(fromRight: 66)
            try click(fromRight: 22)
            #expect(actions == ["create"])
        }
    }

    @Test func tabletDividerResizesFromTheLineAwayFromTheRestingGrip() throws {
        _ = NSApplication.shared
        let suite = "corptie-ipad-drag-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let width = PadWorkspaceColumnWidth(defaults: defaults)
        let layout = try #require(PadWorkspaceLayoutPolicy.columns(isRegularWidth: true, width: 920))
        let host = NSHostingView(rootView: HStack(spacing: 0) {
            Color.white.modifier(PadWorkspaceColumnFrame(layout: layout, width: width))
            PadWorkspaceDivider(layout: layout, width: width)
            Color.white
        }
        .environment(\.layoutDirection, .leftToRight)
        .environment(\.colorScheme, .light))
        let window = NSWindow(contentRect: .init(x: -10_000, y: 0, width: 920, height: 400),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        func send(_ type: NSEvent.EventType, x: CGFloat) throws {
            let event = try #require(NSEvent.mouseEvent(with: type, location: .init(x: x, y: 100),
                modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
                pressure: type == .leftMouseUp ? 0 : 1))
            window.sendEvent(event)
            RunLoop.main.run(until: Date().addingTimeInterval(0.04))
        }
        func gripBrightness() throws -> (touch: CGFloat, middle: CGFloat) {
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let scale = CGFloat(bitmap.pixelsWide) / host.bounds.width
            let x = Int((width.width(in: layout) + 1) * scale)
            let touch = try #require(bitmap.colorAt(x: x, y: bitmap.pixelsHigh * 3 / 4)?.usingColorSpace(.sRGB))
            let middle = try #require(bitmap.colorAt(x: x, y: bitmap.pixelsHigh / 2)?.usingColorSpace(.sRGB))
            return (touch.redComponent, middle.redComponent)
        }
        try send(.leftMouseDown, x: 364)
        try send(.leftMouseDragged, x: 324)
        #expect(width.width(in: layout) == 328)
        #expect(PadWorkspaceColumnWidth(defaults: defaults).width(in: layout) == 368)
        let dragging = try gripBrightness()
        #expect(dragging.touch < dragging.middle)
        try send(.leftMouseDragged, x: 310)
        try send(.leftMouseUp, x: 310)
        #expect(width.width(in: layout) == 314)
        #expect(PadWorkspaceColumnWidth(defaults: defaults).width(in: layout) == 314)
        let released = try gripBrightness()
        #expect(released.middle < released.touch)
    }

    @Test func tabletSessionOwnsIndentationButDoesNotOpenOnDisclosureOrCancellation() throws {
        _ = NSApplication.shared
        let layout = PadSessionListRow(grouped: true, selected: false, showsSeparator: true, tablet: true,
                                       branch: PadSessionBranch(depth: 2, continuations: 1, parentTitle: "父任务"))
        var opens = 0
        var toggles = 0
        let host = NSHostingView(rootView: HStack(spacing: 0) {
            Button { opens += 1 } label: {
                layout.label { Text("子任务").font(PadOutlineMetrics.sessionTitle) }
            }
            .buttonStyle(ProjectOutlineRowButtonStyle())
            Button { toggles += 1 } label: {
                Image(systemName: "chevron.right").frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
        }
        .modifier(layout)
        .padGroupGuide(phone: false)
        .background(Color.white)
        .environment(\.colorScheme, .light)
        .environment(\.layoutDirection, .leftToRight))
        let window = NSWindow(contentRect: .init(x: -10_000, y: 0, width: 320, height: 44),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        #expect(host.fittingSize.height == 44)

        func send(_ type: NSEvent.EventType, x: CGFloat, y: CGFloat = 22) throws {
            let event = try #require(NSEvent.mouseEvent(with: type, location: .init(x: x, y: y),
                modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
                pressure: type == .leftMouseUp ? 0 : 1))
            window.sendEvent(event)
            RunLoop.main.run(until: Date().addingTimeInterval(0.03))
        }
        func edgeBrightness() throws -> (left: CGFloat, right: CGFloat) {
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let scale = bitmap.pixelsWide / 320
            let y = bitmap.pixelsHigh / 2
            let left = try #require(bitmap.colorAt(x: 37 * scale, y: y)?.usingColorSpace(.sRGB))
            let right = try #require(bitmap.colorAt(x: 314 * scale, y: y)?.usingColorSpace(.sRGB))
            return (left.redComponent, right.redComponent)
        }
        let idle = try edgeBrightness()
        try send(.leftMouseDown, x: 20)
        try send(.leftMouseUp, x: 20)
        #expect(opens == 0)
        try send(.leftMouseDown, x: 37)
        #expect(opens == 0)
        let pressed = try edgeBrightness()
        #expect(idle.left - pressed.left > 0.08)
        #expect(pressed.left == pressed.right)
        try send(.leftMouseDragged, x: 37, y: 120)
        try send(.leftMouseUp, x: 37, y: 120)
        #expect(opens == 0)
        let cancelled = try edgeBrightness()
        #expect(cancelled.left == idle.left && cancelled.right == idle.right)
        try send(.leftMouseDown, x: 37)
        try send(.leftMouseUp, x: 37)
        #expect(opens == 1)
        try send(.leftMouseDown, x: 300)
        let accessory = try edgeBrightness()
        #expect(accessory.left == idle.left)
        #expect(accessory.right < idle.right)
        try send(.leftMouseUp, x: 300)
        #expect(toggles == 1)
        #expect(opens == 1)
    }

    @Test func phoneChildProgressPreservesDecisionsAndReclamationWarnings() throws {
        var hierarchy = try JSONDecoder().decode(TaskHierarchySummary.self, from: Data("""
        {"version":1,"rootWorkerSessionId":"parent","depth":0,"revision":1,"childCount":3,"completedChildCount":1,
         "activeChildCount":2,"runningChildCount":2,"actions":{"createChild":{"available":true}},
         "acceptance":{"state":"pending"}}
        """.utf8))
        func progress() -> PadPhoneChildProgress {
            PadPhoneChildProgress(hierarchy: hierarchy, count: 3, isActive: true)
        }
        #expect(progress().progress == "1/3")
        #expect(progress().warning == nil)
        hierarchy.decisionChildCount = 1
        #expect(progress().warning == "1 待决定 · 1/3")
        hierarchy.reclamationBatch = try JSONDecoder().decode(TaskHierarchySummary.ReclamationBatch.self,
            from: Data(#"{"total":3,"completed":1}"#.utf8))
        #expect(progress().warning == "2 项回收未完成")
        #expect(PadPhoneChildProgress(hierarchy: nil, count: 2, isActive: false).progress == "0/2")
        #expect(PadPhoneChildProgress(hierarchy: nil, count: 0, isActive: false).progress == nil)
    }

    @Test func phoneConversationFontsUseTheChatListScaleWithoutChangingTabletText() {
        let sizes: [(DynamicTypeSize, CGFloat, CGFloat, CGFloat, CGFloat)] = [
            (.xSmall, 14, 13, 12, 11), (.small, 15, 14, 13, 12), (.medium, 16, 15, 14, 13),
            (.large, 17, 16, 15, 14), (.xLarge, 19, 17, 16, 15), (.xxLarge, 19, 17, 16, 15),
            (.xxxLarge, 23, 21, 20, 18), (.accessibility1, 26, 24, 22, 21), (.accessibility5, 26, 24, 22, 21)
        ]
        for (size, body, title, preview, date) in sizes {
            let fonts = PadPhoneTypography(size)
            #expect(fonts.title == Font.system(size: title, weight: .semibold))
            #expect(fonts.preview == Font.system(size: preview))
            #expect(fonts.date == Font.system(size: date))
            for role in [ConversationSurfaceRole.user, .assistant] {
                let mobile = PadPhoneTypography.message(role, isPhone: true, size: size)
                #expect(mobile.bodySize == body && mobile.userBodySize == body)
                #expect(PadPhoneTypography.message(role, isPhone: false, size: size) == .codexReading)
            }
        }
        #expect(PadPhoneTypography.navigationTitle == Font.system(size: 17, weight: .semibold).monospacedDigit())
        #expect(PadPhoneTypography.navigationSubtitle == Font.system(size: 13))
    }

    @Test func phoneGroupKeepsDisclosureOnTheSecondLineAndOpensTheRestOfTheRow() throws {
        _ = NSApplication.shared
        let layout = PadSessionListRow(grouped: true, selected: false, showsSeparator: true)
        var opens = 0
        var toggles = 0
        let host = NSHostingView(rootView: layout.groupedContent("双端工作台与账号界面改版", dynamicTypeSize: .large) {
            Text("09:03")
        } status: {
            Label("布局已更新", systemImage: "checkmark").lineLimit(1)
        } actions: {
            Button { toggles += 1 } label: {
                HStack(spacing: 6) {
                    PadPhoneChildProgress(hierarchy: nil, count: 1, isActive: true)
                    Image(systemName: "chevron.down").font(.caption).frame(width: 11)
                }
                .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
        }
        .background {
            Button { opens += 1 } label: { Color.clear.contentShape(Rectangle()) }
                .buttonStyle(ProjectOutlineRowButtonStyle())
        }
        .modifier(layout)
        .padGroupGuide(phone: true)
        .frame(width: 288)
        .environment(\.layoutDirection, .leftToRight))
        let size = host.fittingSize
        let window = NSWindow(contentRect: .init(origin: .init(x: -10_000, y: 0), size: size),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        func click(_ x: CGFloat, _ y: CGFloat) throws {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let event = try #require(NSEvent.mouseEvent(with: type, location: .init(x: x, y: y),
                    modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
                    pressure: type == .leftMouseUp ? 0 : 1))
                window.sendEvent(event)
                RunLoop.main.run(until: Date().addingTimeInterval(0.03))
            }
        }
        try click(24, 22)
        #expect(opens == 0 && toggles == 0)
        try click(32, size.height - 16)
        try click(32, 22)
        try click(size.width - 21, size.height - 16)
        #expect(opens == 3 && toggles == 0)
        try click(size.width - 21, 22)
        #expect(opens == 3 && toggles == 1)
        try click(size.width - 8, 22)
        #expect(opens == 4 && toggles == 1)
    }

    @Test func narrowPhoneGroupReservesTheSameTrailingInsetAtLargeTextSizes() throws {
        let layout = PadSessionListRow(grouped: true, selected: false, showsSeparator: false,
                                       branch: .child(of: nil, title: "父任务", hasNext: false))
        for large in [false, true] {
            let row = layout.groupedContent(String(repeating: "长标题", count: 12),
                                          dynamicTypeSize: large ? .accessibility2 : .large) {
                Color.primary.frame(width: 42, height: 12)
            } status: {
                Color.primary.frame(width: 76, height: 18)
            } actions: {
                Color.primary.frame(width: 100, height: 44)
            }
            .padGroupGuide(phone: true)
            .frame(width: 288)
            .environment(\.layoutDirection, .leftToRight)
            .environment(\.dynamicTypeSize, large ? .accessibility2 : .large)
            let image = try #require(ImageRenderer(content: row).cgImage)
            let bitmap = NSBitmapImageRep(cgImage: image)
            func paintedPixels(_ x: Int) -> Int {
                (0..<image.height).filter { (bitmap.colorAt(x: x, y: $0)?.alphaComponent ?? 0) > 0 }.count
            }
            #expect(image.width == 288)
            #expect(paintedPixels(271) == 12 + 44)
            #expect(paintedPixels(272) == 0)
            #expect(paintedPixels(39) == 0)
            if large { #expect(image.height >= 10 + 12 + 18 + 44) }
        }
    }

    @Test func phoneGroupMoreButtonStaysCenteredAndEndsTheGuide() throws {
        let footer = Color.primary.frame(width: 80, height: 20)
            .frame(maxWidth: .infinity, minHeight: 44)
            .padGroupMoreButton(phone: true)
            .frame(width: 288)
            .environment(\.layoutDirection, .leftToRight)
        let image = try #require(ImageRenderer(content: footer).cgImage)
        let bitmap = NSBitmapImageRep(cgImage: image)
        func painted(_ x: Int, _ y: Int) -> Bool {
            (bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0
        }
        #expect(image.height == 44)
        #expect((0..<44).filter { painted(24, $0) }.count == 36)
        #expect((25..<288).filter { painted($0, 22) } == Array(104..<184))
    }

    @Test func sessionListDrawsOnlyOneInsetPixelBetweenRows() throws {
        for (scheme, scale, grouped, tablet, showsAvatar, depth, nextDepth, titleEdge) in [
            (ColorScheme.light, CGFloat(2), true, false, false, 0, 0, CGFloat(46)),
            (.dark, 3, true, false, false, 0, 1, 62),
            (.light, 2, true, false, false, 1, 0, 46),
            (.dark, 3, false, false, false, 0, 0, 30),
            (.light, 2, true, true, false, 0, 0, 41),
            (.dark, 3, false, false, true, 0, 0, 56)
        ] {
            let rows = VStack(spacing: 0) {
                ForEach(0..<2) { index in
                    let row = Color.clear.frame(height: 44)
                        .modifier(PadSessionListRow(grouped: grouped, selected: false, showsSeparator: index == 0,
                                                    tablet: tablet, branch: (index == 0 ? depth : nextDepth) == 0
                                                        ? nil : .child(of: nil, title: "父任务", hasNext: false),
                                                    showsProjectAvatar: showsAvatar, nextDepth: nextDepth))
                    if grouped { row.padGroupGuide(phone: !tablet) } else { row }
                }
            }
            .frame(width: 180)
            .environment(\.colorScheme, scheme)
            .environment(\.displayScale, scale)
            let renderer = ImageRenderer(content: rows)
            renderer.scale = scale
            let image = try #require(renderer.cgImage)
            let bitmap = NSBitmapImageRep(cgImage: image)
            let edge = Int(44 * scale)
            let inset = Int(titleEdge * scale)
            let end = image.width - (grouped && !tablet ? Int(16 * scale) : 0)
            #expect(image.height == 2 * edge)
            let paintedLines = (0..<image.height).filter {
                (bitmap.colorAt(x: end - 1, y: $0)?.alphaComponent ?? 0) > 0
            }
            #expect(paintedLines == [edge - 1])
            if end < image.width {
                #expect(bitmap.colorAt(x: end, y: edge - 1)?.alphaComponent == 0)
            }
            #expect(bitmap.colorAt(x: inset - 1, y: edge - 1)?.alphaComponent == 0)
            #expect((bitmap.colorAt(x: inset, y: edge - 1)?.alphaComponent ?? 0) > 0)
        }
    }

    @Test func tabletGroupGuideFollowsRowHeightsAcrossColumnWidths() throws {
        let nested = PadSessionListRow(grouped: true, selected: true, showsSeparator: false, tablet: true,
                                      branch: .init(depth: 4, continuations: 3, parentTitle: "父会话"))
        for width in [PadWorkspaceLayoutPolicy.outlineWidth, PadWorkspaceLayoutPolicy.preferredOutlineWidth, 502] {
            for size in [DynamicTypeSize.large, .accessibility2] {
                let group = VStack(spacing: 0) {
                    Color.clear.frame(height: 44).padGroupGuide(phone: false, last: false)
                    nested.groupedContent(String(repeating: "带有较长标题的子会话", count: 5), dynamicTypeSize: size) {
                        Text("18:56")
                    } status: {
                        Color.primary.frame(height: 18)
                    } actions: {
                        Color.primary.frame(width: 44, height: 44)
                    }
                    .modifier(nested)
                    .padGroupGuide(phone: false, last: false)
                    Color.primary.frame(width: 80, height: 20)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .padGroupMoreButton(phone: false)
                }
                .padding(.horizontal, ConsoleProjectOutlineMetrics.groupHorizontalInset)
                .environment(\.dynamicTypeSize, size)
                .environment(\.layoutDirection, .leftToRight)
                .environment(\.displayScale, 2)
                let renderer = ImageRenderer(content: group)
                renderer.scale = 2
                renderer.proposedSize = .init(width: width, height: 800)
                let image = try #require(renderer.cgImage)
                let bitmap = NSBitmapImageRep(cgImage: image)
                func alpha(_ x: Int, _ y: Int) -> CGFloat {
                    bitmap.colorAt(x: x, y: y)?.alphaComponent ?? -1
                }
                #expect(image.width == Int(width * 2))
                #expect(image.height >= 2 * (44 + 48 + 44) && image.height < 800)
                // Rows of different heights share a continuous guide, ending 8 pt above the bottom.
                let end = image.height - 16
                #expect((0..<end).allSatisfy { alpha(51, $0) > 0.15 && alpha(52, $0) > 0.15 })
                #expect((end..<image.height).allSatisfy { alpha(52, $0) == 0 })
                #expect((0..<image.height).allSatisfy { alpha(53, $0) == 0 && alpha(77, $0) == 0 })
                let footerY = image.height - 44
                #expect(alpha(93, footerY) == 0 && alpha(94, footerY) > 0.8)
            }
        }
    }

    @Test func tabletSelectionLeavesAnUninterruptedGuideAndClearGutter() throws {
        for scheme in [ColorScheme.light, .dark] {
            let row = Color.clear.frame(height: 48)
                .modifier(PadSessionListRow(grouped: true, selected: true, showsSeparator: true, tablet: true))
                .padGroupGuide(phone: false, last: false)
                .padding(.horizontal, ConsoleProjectOutlineMetrics.groupHorizontalInset)
                .frame(width: 320)
                .environment(\.layoutDirection, .leftToRight)
                .environment(\.colorScheme, scheme)
                .environment(\.displayScale, 2)
            let renderer = ImageRenderer(content: row)
            renderer.scale = 2
            let bitmap = NSBitmapImageRep(cgImage: try #require(renderer.cgImage))
            func alpha(_ x: Int, _ y: Int) -> CGFloat {
                bitmap.colorAt(x: x, y: y)?.alphaComponent ?? -1
            }
            #expect(bitmap.pixelsWide == 640 && bitmap.pixelsHigh == 96)
            #expect((0..<96).allSatisfy { alpha(52, $0) > 0.15 })
            #expect((53..<78).allSatisfy { alpha($0, 48) == 0 })
            let fill = alpha(78, 48)
            #expect(abs(fill - ProjectOutlineMetrics.selectionOpacity) < 0.005)
            #expect(alpha(623, 48) == fill && alpha(624, 48) == 0)
            #expect(alpha(78, 4) == 0 && alpha(623, 91) == 0)
            #expect(alpha(300, 4) == fill && alpha(300, 91) == fill)
            #expect(alpha(300, 3) == 0 && alpha(300, 95) == 0)
        }
    }

    @Test func selectedPhoneSessionUsesAFlatHighlightAcrossTheRow() throws {
        for scheme in [ColorScheme.light, .dark] {
            let row = Color.clear.frame(height: 44)
                .modifier(PadSessionListRow(grouped: true, selected: true, showsSeparator: false))
                .frame(width: 320)
                .environment(\.colorScheme, scheme)
            let image = try #require(ImageRenderer(content: row).cgImage)
            let bitmap = NSBitmapImageRep(cgImage: image)
            let center = try #require(bitmap.colorAt(x: image.width / 2, y: image.height / 2)?.usingColorSpace(.sRGB))
            #expect(abs(center.alphaComponent - ProjectOutlineMetrics.selectionOpacity) < 0.005)
            #expect(center.redComponent == (scheme == .light ? 0 : 1))
            #expect(bitmap.colorAt(x: 0, y: 0)?.alphaComponent == center.alphaComponent)
            #expect(bitmap.colorAt(x: image.width - 1, y: image.height - 1)?.alphaComponent == center.alphaComponent)
        }
    }
    #endif

    @Test func optionalTabsIgnoreUnknownRequiredAndDuplicateStoredEntries() {
        #expect(PadTabPreferences.normalized(["settings", "workspace", "unknown", "agents", "agents"])
            == [])
        #expect(PadTabPreferences.normalized(["resources", "agents", "worktrees", "automations"])
            == [.automations, .worktrees, .resources])
        #expect(PadTabPreferences.normalized([]).isEmpty)
    }

    @Test func statusBarBackdropUsesSafeAreaAndOnlyAShortFade() {
        #expect(PadStatusBarBackdropLayout.height(topInset: 24) == 40)
        #expect(PadStatusBarBackdropLayout.height(topInset: 0) == 0)
        #expect(PadStatusBarBackdropLayout.height(topInset: -1) == 0)
        #expect(PadStatusBarBackdropLayout.solidStop(topInset: 24) == 0.6)
        #expect(PadStatusBarBackdropLayout.solidStop(topInset: 0) == 0)
    }

    @Test func statusBarBackdropHasOneIPadOnlyOwnerWithoutScrollTracking() throws {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources/PadAppShell.swift")
        let source = try String(contentsOf: url, encoding: .utf8)
        #expect(source.components(separatedBy: "PadUnifiedStatusBarBackdrop()").count == 2)
        #expect(source.contains("if isTablet, tab == .workspace"))
        #expect(source.contains("content.scrollEdgeEffectHidden(true, for: .top)"))
        let backdrop = source.components(separatedBy: "private struct PadUnifiedStatusBarBackdrop: View")[1]
            .components(separatedBy: "private struct PadUnifiedTopScrollEdges")[0]
        #expect(backdrop.contains(".mask {"))
        #expect(backdrop.contains(".allowsHitTesting(false)"))
        #expect(!backdrop.contains("@State"))
        #expect(!backdrop.contains("onScroll"))
        #expect(!backdrop.contains(".shadow("))
    }
    @Test func worktreeErrorsPreserveStageAndServerCode() {
        let rejected = PadWorktreeFailure.describe(
            ClientServiceFailure(statusCode: 400, code: "BRANCH_OPERATION_INVALID"),
            stage: "生成集成计划", mutation: true)
        #expect(rejected.contains("生成集成计划"))
        #expect(rejected.contains("BRANCH_OPERATION_INVALID"))
        #expect(rejected.contains("HTTP 400"))
        #expect(!rejected.contains("同步失败"))
        let unknown = PadWorktreeFailure.describe(URLError(.timedOut), stage: "确认计划", mutation: true)
        #expect(unknown.contains("不要重复提交"))
        let read = PadWorktreeFailure.describe(URLError(.timedOut), stage: "读取仓库状态")
        #expect(!read.contains("执行结果未确认"))
    }
    @Test func mentionMenuStaysAboveComposerWithinAvailableViewport() {
        let full = PadMentionMenuPlacement(moduleTop: 600, moduleWidth: 500, preferredHeight: 326)
        #expect(full.width == 360 && full.height == 326)
        #expect(full.offsetY + full.height == -8)
        let keyboard = PadMentionMenuPlacement(moduleTop: 180, moduleWidth: 280, preferredHeight: 326)
        #expect(keyboard.width == 280 && keyboard.height == 164)
        #expect(180 + keyboard.offsetY == 8)
        #expect(keyboard.offsetY + keyboard.height == -8)
        let unavailable = PadMentionMenuPlacement(moduleTop: 10, moduleWidth: 280, preferredHeight: 326)
        #expect(unavailable.height == 0)
    }
    @Test func projectActivitySortTracksAllSessionsAndFallsBackOnlyWithoutSessions() throws {
        let workspace = PadWorkspace()
        workspace.projects = try JSONDecoder().decode([ClientProject].self, from: Data("""
        [{"id":"a","name":"A","status":"active","updatedAt":"2026-09-30"},
         {"id":"b","name":"B","status":"active","updatedAt":"2026-09-01"},
         {"id":"c","name":"C","status":"active","updatedAt":"2026-09-03"}]
        """.utf8))
        func sessions(_ latest: String, progressUpdate: String = "2026-10-01") throws -> [ClientSession] {
            try JSONDecoder().decode([ClientSession].self, from: Data("""
            [{"id":"a1","title":"A","projectId":"a","workerSessionId":"task:a","executionStatus":"complete","lastMessageAt":"2026-09-02","sortAt":"2026-09-02","updatedAt":"\(progressUpdate)"},
             {"id":"b1","title":"B","projectId":"b","workerSessionId":"task:b","executionStatus":"complete","lastMessageAt":"2026-09-01","sortAt":"2026-09-01","updatedAt":"2026-09-01"},
             {"id":"b2","title":"Discussion","projectId":"b","sessionKind":"projectChat","executionStatus":"complete","lastMessageAt":"\(latest)","sortAt":"\(latest)","updatedAt":"2026-10-01"},
             {"id":"chat","title":"Chat","executionStatus":"complete","updatedAt":"2026-10-01"}]
            """.utf8))
        }
        workspace.sessions = try sessions("2026-09-04")
        workspace.rebuildGroups()
        #expect(workspace.latestSessionActivityByProject == ["a": "2026-09-02", "b": "2026-09-04"])
        #expect(workspace.latestSessionActivityByTask == ["task:a": "2026-09-02", "task:b": "2026-09-01"])
        #expect(PadOutlineSort.updated.projects(workspace.projects,
            latestSessionActivity: workspace.latestSessionActivityByProject).map(\.id) == ["b", "c", "a"])
        workspace.sessions = try sessions("2026-09-04", progressUpdate: "2026-10-08")
        workspace.rebuildGroups()
        #expect(workspace.latestSessionActivityByProject == ["a": "2026-09-02", "b": "2026-09-04"])
        workspace.sessions = try sessions("2026-09-01")
        workspace.rebuildGroups()
        #expect(PadOutlineSort.updated.projects(workspace.projects,
            latestSessionActivity: workspace.latestSessionActivityByProject).map(\.id) == ["c", "a", "b"])
        workspace.sessions = []
        workspace.rebuildGroups()
        #expect(workspace.latestSessionActivityByProject.isEmpty)
    }
    @Test func outlineSortPreservesDefaultAndUsesStableTies() throws {
        let projects = try JSONDecoder().decode([ClientProject].self, from: Data("""
        [{"id":"b","name":"B","status":"active","updatedAt":"2026-01-02"},
         {"id":"a","name":"A","status":"active","updatedAt":"2026-01-02"},
         {"id":"c","name":"C","status":"active","updatedAt":"2026-01-03"}]
        """.utf8))
        #expect(PadOutlineSort.standard.projects(projects).map(\.id) == ["b", "a", "c"])
        #expect(PadOutlineSort.updated.projects(projects).map(\.id) == ["c", "a", "b"])
        #expect(PadOutlineSort.name.projects(projects).map(\.id) == ["a", "b", "c"])
        let tasks = try JSONDecoder().decode([ClientWorkerSession].self, from: Data("""
        [{"id":"b","title":"B","projectId":"w","lifecycleState":"todo","executionStatus":"idle","createdAt":"2026-01-01","updatedAt":"2026-01-01"},
         {"id":"a","title":"A","projectId":"w","lifecycleState":"todo","executionStatus":"idle","createdAt":"2026-01-02","updatedAt":"2026-01-02"},
         {"id":"c","title":"C","projectId":"w","lifecycleState":"todo","executionStatus":"idle","createdAt":"2026-01-03","updatedAt":"2026-01-03","archived":true}]
        """.utf8))
        #expect(PadOutlineSort.standard.tasks(tasks).map(\.id) == ["b", "a"])
        #expect(PadOutlineSort.updated.tasks(tasks).map(\.id) == ["a", "b"])
        #expect(PadOutlineSort.updated.tasks(tasks, latestSessionActivity: ["b": "2026-02-01"]).map(\.id) == ["b", "a"])
        #expect(PadOutlineSort.name.tasks(tasks).map(\.id) == ["a", "b"])
        #expect(PadOutlineSort.standard.tasks(tasks, showingArchived: true).map(\.id) == ["c"])
    }
    private func fixture() throws -> (PadConnection, PadControlStore) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ControlProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://control.invalid")!),
            bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        ControlProtocol.fail = false; ControlProtocol.calls = []; ControlProtocol.phase = 0
        return (connection, PadControlStore())
    }

    @Test func settingsHaveDesktopOrderWithNoStandaloneRoleOrOverflowTab() {
        #expect(PadTab.allCases == [.workspace, .automations, .worktrees, .resources, .settings])
        #expect(PadTab(rawValue: 3) == nil)
        #expect(PadTab(rawValue: 4) == .resources)
        #expect(PadTab(rawValue: 5) == .settings)
        #expect(PadTab.settings.resources.isEmpty)
        #expect(PadTab.worktrees.resources == [.repositories])
        #expect(PadSettingsGroup.allCases.map(\.tabs) == [
            [.general, .provider, .tokenUsage, .appearance, .notifications],
            [.devices, .proxy, .gateway], [.roles, .memory, .archivedSessions]
        ])
        #expect(PadSettingsGroup.allCases.flatMap(\.tabs) == PadSettingsTab.allCases)
        #expect(PadSettingsTab.allCases.map(\.titleKey) == ["通用", "执行引擎", "用量统计", "外观", "通知", "设备管理",
            "代理", "网关", "BOT", "记忆", "已归档会话"])
    }

    private actor RoleRequests {
        private(set) var bodies: [Data] = []
        func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/settings/roles")
            #expect(request.httpMethod == "POST")
            bodies.append(try #require(request.httpBody))
            if bodies.count == 1 { throw URLError(.networkConnectionLost) }
            return (Data(#"{"schemaVersion":1,"value":{"id":"role:confirmed"}}"#.utf8),
                HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }

    private func botConnection(_ handler: @escaping BackendTransport.DataHandler) throws -> PadConnection {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: handler, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let connection = PadConnection(additionalHost: true, transportOverride: transport,
            credentials: DeviceCredentials(serverId: "paired", deviceId: "phone", accessToken: "test",
                refreshToken: "test", accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "paired"
        connection.connected = true
        return connection
    }

    @Test func botCreationReusesOriginalRequestAfterLostResponseAndMergesPushOnce() async throws {
        let requests = RoleRequests()
        let connection = try botConnection { try await requests.respond($0) }
        let store = PadControlStore()
        let target = try #require(PadRoleCreationTarget(connection: connection, store: store, name: "Mac"))
        var draft = ClientRoleDraft()
        draft.name = "会议助手"
        draft.description = "整理待办"
        draft.systemPrompt = "按日期分组"
        draft.avatarReference = "corptie-role-avatar://v1/cartoon-dog"
        draft.skillIds = ["skill:1"]
        do { _ = try await target.create(draft); Issue.record("Missing result must be reconciled") }
        catch { #expect(target.unresolved?.requestId == draft.requestId) }
        #expect(!target.saving && !target.completed && store.roleIDs.isEmpty)
        var other = ClientRoleDraft()
        other.name = "Other"
        let id = try await target.create(other)
        #expect(target.completed && target.unresolved == nil)
        #expect(store.roleIDs == [id])
        #expect(store.roleNames[id] == draft.name && store.roleAvatars[id] == draft.avatarReference)
        do { _ = try await target.create(other); Issue.record("Duplicate submission") } catch {}
        let bodies = await requests.bodies
        try #require(bodies.count == 2)
        let sent = try #require(try JSONSerialization.jsonObject(with: bodies[0]) as? NSDictionary)
        let replay = try #require(try JSONSerialization.jsonObject(with: bodies[1]) as? NSDictionary)
        #expect(sent == replay)
        #expect(sent["requestId"] as? String == draft.requestId)
        #expect(sent["systemPrompt"] as? String == draft.systemPrompt)
        #expect(sent["skillIds"] as? [String] == draft.skillIds)
        #expect(sent["providerId"] == nil && sent["mcpIds"] == nil)
        let update = try JSONDecoder().decode(ClientControlUpdate.self, from:
            Data(#"{"kind":"agents","items":[{"id":"role:confirmed","name":"已更新","status":"available"},{"id":"role:offline","name":"停用","status":"disabled"}]}"#.utf8))
        store.apply([.roles: update])
        store.acceptCreatedRole(id, draft: draft)
        #expect(store.roleIDs == [id])
        #expect(store.roleNames[id] == "已更新")
    }

    @Test func botCreationRejectsInvalidNamesUnavailableHostsAndChangedIdentity() async throws {
        let connection = try botConnection { _ in
            Issue.record("Must not send a request")
            throw ClientConnectionError.invalidResponse
        }
        let store = PadControlStore()
        let relay = PadConnection(gateway: connection,
            host: ClientSharedHost(hostId: UUID(), name: "Shared", scope: "workspace", principalId: UUID()))
        #expect(PadRoleCreationTarget(connection: relay, store: store, name: "Shared") == nil)
        #expect(PadRoleCreationTarget(connection: connection, store: store, name: "Mac", available: { false }) == nil)
        let workspace = PadWorkspace()
        let target = try #require(PadRoleCreationTarget(connection: connection, store: store, name: "Mac",
            available: { !workspace.realtimeReconnectFailed }))
        var draft = ClientRoleDraft()
        draft.name = "1 name"
        do { _ = try await target.create(draft); Issue.record("Invalid title") } catch {}
        draft.name = "Valid"
        connection.streamInterrupted = true
        #expect(!target.writable && !target.showsConnectionIssue)
        do { _ = try await target.create(draft); Issue.record("Offline write") } catch {}
        workspace.realtimeReconnectFailed = true
        #expect(!target.writable && target.showsConnectionIssue)
        workspace.realtimeReconnectFailed = false
        connection.streamInterrupted = false
        #expect(target.writable && !target.showsConnectionIssue)
        connection.serverID = "elsewhere"
        #expect(!target.matchesConnection && target.showsConnectionIssue)
        do { _ = try await target.create(draft); Issue.record("Wrong host") } catch {}
        #expect(!target.saving && !target.completed && target.unresolved == nil)
        #expect(store.roleIDs.isEmpty)
    }

    @Test func botCreationDenialKeepsFormEditable() async throws {
        let connection = try botConnection { _ in throw ClientServiceFailure(statusCode: 403, code: "HOST_ACCESS_DENIED") }
        let store = PadControlStore()
        let target = try #require(PadRoleCreationTarget(connection: connection, store: store, name: "Mac"))
        var draft = ClientRoleDraft()
        draft.name = "Valid"
        do { _ = try await target.create(draft); Issue.record("Unexpected success") }
        catch { #expect((error as? ClientServiceFailure)?.statusCode == 403) }
        #expect(!target.saving && !target.completed && target.unresolved == nil && store.roleIDs.isEmpty)
    }

    @Test func roleAvatarsReuseControlPushWithoutReadingPerRow() async throws {
        let (connection, store) = try fixture()
        defer { store.pause() }
        let update = try JSONDecoder().decode(ClientControlUpdate.self, from:
            Data(#"{"kind":"agents","items":[{"id":"agent:1","name":"策划","avatarReference":"corptie-role-avatar://v1/ink-boy"}]}"#.utf8))
        store.apply([.roles: update])
        let session = try JSONDecoder().decode(ClientSession.self, from:
            Data(#"{"id":"s","title":"Chat","roleId":"agent:1","executionStatus":"idle","updatedAt":"now"}"#.utf8))
        let id = try #require(session.roleId)
        #expect(store.roleAvatars[id] == "corptie-role-avatar://v1/ink-boy")
        store.activate(.settings, connection: connection)
        store.setRolesVisible(true, connection: connection)
        store.invalidate(connection)
        #expect(store.dirty.isEmpty)
        store.apply([.roles: try JSONDecoder().decode(ClientControlUpdate.self, from:
            Data(#"{"kind":"agents","items":[]}"#.utf8))])
        #expect(store.roleAvatars.isEmpty)
        #expect(ControlProtocol.calls.isEmpty)
    }

    @Test func hiddenPagesDoNotFetchAndInvalidationPreservesSelection() async throws {
        let (connection, store) = try fixture()
        defer { store.pause() }
        store.routes[.settings] = PadControlSelection(kind: .roles, id: "agent:1")
        store.activate(.settings, connection: connection)
        store.invalidate(connection)
        try await Task.sleep(for: .milliseconds(600))
        #expect(ControlProtocol.calls.isEmpty)
        // Legacy invalidations wait until the role subpage is actually open.
        store.setRolesVisible(true, connection: connection)
        for _ in 0..<40 {
            if store.items[.skills] != nil { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(store.items[.roles]?.first?.name == "Before")
        #expect(!ControlProtocol.calls.contains { $0.contains("repositories") || $0.contains("automations") })
        ControlProtocol.phase = 1
        store.invalidate(connection)
        for _ in 0..<40 {
            if store.items[.roles]?.first?.name == "After" { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(store.items[.roles]?.first?.name == "After")
        #expect(store.routes[.settings]?.id == "agent:1")
        #expect(store.visibleTab == .settings)
        store.setRolesVisible(false, connection: connection)
        let calls = ControlProtocol.calls.count
        store.invalidate(connection)
        try await Task.sleep(for: .milliseconds(600))
        #expect(ControlProtocol.calls.count == calls)
    }

    @Test func refreshAppliesDeletionsAndDenialIsNotEmptySuccess() async throws {
        let (connection, store) = try fixture()
        await store.refresh(.roles, connection: connection)
        #expect(store.items[.roles]?.count == 1)
        ControlProtocol.phase = 2
        await store.refresh(.roles, connection: connection)
        #expect(store.items[.roles]?.isEmpty == true)
        ControlProtocol.fail = true
        await store.refresh(.roles, connection: connection)
        #expect(store.errors[.roles]?.contains("拒绝") == true)
    }

    @Test func changingSessionClearsOldTimelineButReselectingDoesNot() {
        let workspace = PadWorkspace()
        workspace.selection = "one"
        workspace.before = "history-anchor"
        workspace.messages = [ClientMessage(id: "m1", text: "hello")]
        workspace.drafts["one"] = "draft"
        workspace.selection = "one"
        #expect(workspace.before == "history-anchor")
        #expect(workspace.messages.map(\.id) == ["m1"])
        workspace.selection = "two"
        #expect(workspace.before == nil)
        #expect(workspace.messages.isEmpty)
        #expect(workspace.drafts["one"] == "draft")
        workspace.selection = "one"
        #expect(workspace.before == "history-anchor")
        #expect(workspace.messages.map(\.id) == ["m1"])
        #expect(!workspace.isLoadingDetail)
    }
}

private final class ControlProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var phase = 0
    nonisolated(unsafe) static var fail = false
    nonisolated(unsafe) static var calls: [String] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url!.path
        Self.calls.append(path)
        #expect(request.httpMethod == "GET")
        let status = Self.fail ? 403 : 200
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
            httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        let rows = Self.phase == 2 ? "[]" : "[{\"id\":\"agent:1\",\"name\":\"\(Self.phase == 0 ? "Before" : "After")\"}]"
        let json = "{\"schemaVersion\":1,\"items\":\(rows),\"hasMore\":false}"
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
