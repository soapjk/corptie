import CorptieConversation
import SwiftUI
import UIKit
import XCTest

@MainActor final class DeviceAdditionLayoutTests: XCTestCase {
    func testButtonsFitPhoneSplitViewAndLargeType() {
        var calls = 0
        let buttons = DeviceAdditionButtons([
            .init(.lan, title: "扫码配对", detail: "同一局域网") { calls += 1 },
            .init(.cloud, title: "Cloud 连接", detail: "同一账号下的 Mac") { calls += 1 }
        ])
        for scheme in [ColorScheme.light, .dark] {
            @MainActor func measure(_ width: CGFloat, type: DynamicTypeSize = .large) -> CGSize {
                let host = UIHostingController(rootView: buttons
                    .environment(\.colorScheme, scheme).dynamicTypeSize(type))
                let size = host.sizeThatFits(in: CGSize(width: width, height: 1600))
                XCTAssertLessThanOrEqual(size.width, width + 1)
                XCTAssertGreaterThanOrEqual(size.height, 44)
                return size
            }
            let wide = measure(680)
            let phone = measure(350)
            let narrow = measure(280)
            XCTAssertLessThan(wide.height, phone.height)
            XCTAssertLessThan(phone.height, narrow.height)
            XCTAssertGreaterThan(measure(350, type: .accessibility2).height, phone.height)
        }
        XCTAssertEqual(calls, 0)
    }
}
