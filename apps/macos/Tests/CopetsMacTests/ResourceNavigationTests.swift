import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMac

@MainActor @Suite struct ResourceNavigationTests {
    @Test func identicalPinsAreBoundToTheOriginatingDevice() {
        let router = AppTabRouter()
        let pin = ClientResourceFocus(id: "artifact:one", version: 2, referenceId: "ref:one")
        let host = UUID()
        for scope in [ClientWorkspaceScope(hostID: host, principalID: UUID()),
                      ClientWorkspaceScope(hostID: host, principalID: UUID())] {
            router.openResource(pin, from: scope.scopedID("session:source"))
            #expect(router.resourceScope == scope)
            #expect(router.resourceFocus == pin)
        }
        router.openResource(pin, from: "session:source")
        #expect(router.resourceScope == nil)
    }

    @Test func resourceTabIsDirectAndExactVersionRoutingDoesNotRewriteTheSessionRoute() {
        let router = AppTabRouter()
        let focus = ClientResourceFocus(id: "artifact:one", version: 3, hash: String(repeating: "a", count: 64))
        router.openResource(focus)
        #expect(router.selectedTab == .resources)
        #expect(router.resourceFocus == focus)
        #expect(AppTab.resources.index == AppTab.worktrees.index + 1)
        #expect(AppTab.resources.systemImage == "folder")
        router.openSession("session:source", source: .deepLink)
        #expect(router.selectedTab == .console)
        #expect(router.pendingSessionId == "session:source")
        #expect(router.resourceFocus == focus)
        router.openResource(.init(id: "", projectId: "project:one"))
        #expect(router.resourceFocus?.projectId == "project:one")
        #expect(router.selectedTab == .resources)
    }
}
