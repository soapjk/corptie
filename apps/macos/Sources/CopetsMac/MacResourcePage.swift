import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation

struct MacResourcePage: View {
    @ObservedObject private var sidebar = MainSidebar.shared
    @ObservedObject var router: AppTabRouter
    @ObservedObject private var selection: AppTabSelectionState
    @ObservedObject private var entities = EntityAPIClient.shared
    init(router: AppTabRouter) { self.router = router; selection = router.selectionState }
    private static func revealFile(_ focus: ClientResourceFocus) async throws {
        let receipt = try await ArtifactAPIClient.shared.localFile(focus)
        NSWorkspace.shared.activateFileViewerSelecting([receipt.fileURL])
    }

    private static func openFile(_ focus: ClientResourceFocus) async throws {
        let receipt = try await ArtifactAPIClient.shared.localFile(focus)
        if let message = await ArtifactSystemApplicationOpener.open(receipt) {
            throw EntityLaunchError(message: message, code: "ARTIFACT_SYSTEM_OPEN_FAILED")
        }
    }

    private static func previewFile(_ focus: ClientResourceFocus) async throws -> URL {
        try await ArtifactAPIClient.shared.localFile(focus).fileURL
    }

    var body: some View {
        GeometryReader { proxy in
        let metrics = MainHeaderMetrics(available: proxy.size.width, sidebar: sidebar)
        let localFiles = BackendClient.shared.settings?.developmentPreview != true
        ResourceBrowser(focus: $router.resourceFocus, active: selection.selectedTab == .resources,
            projects: entities.projects.map { ($0.id, $0.displayName) },
            currentProjectId: BackendClient.shared.selectedSession?.projectId,
            api: { ClientResourceAPI(transport: CorptieAppEnvironment.backendTransport, route: .desktop) },
            openSession: { router.openSession($0, source: .deepLink) },
            revealFile: localFiles ? Self.revealFile : nil,
            openFile: localFiles ? Self.openFile : nil,
            previewImageFile: localFiles ? Self.previewFile : nil,
            columnLayout: ResourceBrowserColumnLayout(
                sidebarBackground: WorkbenchStyle.sidebarColor,
                readingBackground: WorkbenchStyle.canvas,
                titlebarHeight: MainWindowLayoutMetrics.titlebarHeight,
                titlebarLeadingInset: metrics.leading,
                titlebarStatus: AnyView(MainWindowTaskSurfaceView()
                    .environment(\.wideTaskStatus, proxy.size.width - metrics.leading >= 600)),
                preferences: CorptieAppEnvironment.userDefaults
        ), desktopColumns: { catalog, reader, query, create, refresh in
            AnyView(reader.mainSidebar(.resources, configuration: MainSidebarConfiguration(
                placeholder: L10n("搜索标题、摘要、标签"), identifier: "resources.catalog.search", text: query,
                primary: create, tools: refresh
            )) { catalog })
        })
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(WorkbenchStyle.canvas.ignoresSafeArea(.container, edges: .vertical))
            }
        .ignoresSafeArea(.container, edges: .top)
    }
}
