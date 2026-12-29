import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation

struct MacResourcePage: View {
    @ObservedObject private var sidebar = MainSidebar.shared
    @ObservedObject var router: AppTabRouter
    @ObservedObject private var selection: AppTabSelectionState
    private let directory = AppStateStore.shared.deviceProjects
    @State private var displayedRoute: DesktopManagementRoute?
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
        let route = displayedRoute ?? directory.managementRoute(preferred: router.resourceScope)
        return GeometryReader { proxy in
            browser(route: route, width: proxy.size.width)
        }
        .onChange(of: router.resourceScope) { _, scope in
            displayedRoute = directory.managementRoute(preferred: scope)
        }
        .onReceive(directory.managementUpdates(preferred: router.resourceScope)) { value in
            if displayedRoute != value { displayedRoute = value }
        }
        .ignoresSafeArea(.container, edges: .top)
    }

    private func browser(route: DesktopManagementRoute, width: CGFloat) -> some View {
        let metrics = MainHeaderMetrics(available: width, sidebar: sidebar)
        let localFiles = route.local && BackendClient.shared.settings?.developmentPreview != true
        let focus = Binding<ClientResourceFocus?>(get: {
            router.resourceScope == route.scope && route.ready ? router.resourceFocus : nil
        }, set: { value in
            guard route.ready, directory.managementRoute(preferred: router.resourceScope) == route else { return }
            router.setResourceSelection(value, scope: route.scope)
        })
        return ResourceBrowser(focus: focus, active: selection.selectedTab == .resources,
            connected: route.ready, projects: route.local ? entities.projects.map { ($0.id, $0.displayName) } : [],
            currentProjectId: route.rawID(BackendClient.shared.selectedSession?.projectId),
            api: {
                if route.local { return ClientResourceAPI(transport: CorptieAppEnvironment.backendTransport, route: .desktop) }
                guard let transport = route.transport, directory.managementRoute(preferred: route.scope) == route
                else { throw ClientConnectionError.invalidCredential }
                return ClientResourceAPI(transport: transport, route: .pairedDevice)
            },
            openSession: { id in
                if let scope = route.scope {
                    if let target = directory.presentationID(id, in: scope) {
                        router.openSession(target, source: .deepLink)
                    }
                } else if route.local { router.openSession(id, source: .deepLink) }
            },
            revealFile: localFiles ? Self.revealFile : nil,
            openFile: localFiles ? Self.openFile : nil,
            previewImageFile: localFiles ? Self.previewFile : nil,
            columnLayout: ResourceBrowserColumnLayout(
                sidebarBackground: WorkbenchStyle.sidebarColor,
                readingBackground: WorkbenchStyle.canvas,
                titlebarHeight: MainWindowLayoutMetrics.titlebarHeight,
                titlebarLeadingInset: metrics.leading,
                titlebarStatus: AnyView(MainWindowTaskSurfaceView()
                    .environment(\.wideTaskStatus, width - metrics.leading >= 600)),
                preferences: CorptieAppEnvironment.userDefaults
        ), desktopColumns: { catalog, reader, query, create, refresh in
            AnyView(reader.mainSidebar(.resources, configuration: MainSidebarConfiguration(
                placeholder: L10n("搜索标题、摘要、标签"), identifier: "resources.catalog.search", text: query,
                primary: create, tools: refresh, loadsDeviceProjects: true
            )) { catalog })
        })
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(WorkbenchStyle.canvas.ignoresSafeArea(.container, edges: .vertical))
            .id(route.key)
    }
}
