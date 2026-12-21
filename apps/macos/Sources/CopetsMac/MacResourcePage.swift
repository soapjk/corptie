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
    var body: some View {
        GeometryReader { proxy in
        let metrics = MainHeaderMetrics(available: proxy.size.width, sidebar: sidebar)
        ResourceBrowser(focus: $router.resourceFocus, active: selection.selectedTab == .resources,
            projects: entities.projects.map { ($0.id, $0.displayName) },
            currentProjectId: BackendClient.shared.selectedSession?.projectId,
            api: { ClientResourceAPI(transport: CorptieAppEnvironment.backendTransport, route: .desktop) },
            openSession: { router.openSession($0, source: .deepLink) },
            revealFile: { focus in
                guard let version = focus.version else {
                    throw EntityLaunchError(message: "请选择要打开的文档版本。", code: "RESOURCE_VERSION_INVALID")
                }
                let receipt = try await ArtifactAPIClient.shared.localFile(
                    artifactID: focus.id, version: version, referenceID: focus.referenceId, hash: focus.hash)
                try Task.checkCancellation()
                guard (receipt.path as NSString).isAbsolutePath else {
                    throw EntityLaunchError(message: "文档位置不是有效的本机文件路径。", code: "ARTIFACT_PATH_INVALID")
                }
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: receipt.path)])
            }, openFile: { focus in
                guard let version = focus.version else {
                    throw EntityLaunchError(message: "请选择要打开的文档版本。", code: "RESOURCE_VERSION_INVALID")
                }
                let receipt = try await ArtifactAPIClient.shared.localFile(
                    artifactID: focus.id, version: version, referenceID: focus.referenceId, hash: focus.hash)
                try Task.checkCancellation()
                guard (receipt.path as NSString).isAbsolutePath else {
                    throw EntityLaunchError(message: "文档位置不是有效的本机文件路径。", code: "ARTIFACT_PATH_INVALID")
                }
                if let message = await ArtifactSystemApplicationOpener.open(receipt) {
                    throw EntityLaunchError(message: message, code: "ARTIFACT_SYSTEM_OPEN_FAILED")
                }
            }, previewImageFile: { focus in
                guard let version = focus.version else { throw ClientConnectionError.invalidResponse }
                let receipt = try await ArtifactAPIClient.shared.localFile(artifactID: focus.id, version: version, referenceID: focus.referenceId, hash: focus.hash)
                guard receipt.artifactId == focus.id, receipt.version == version,
                      (receipt.path as NSString).isAbsolutePath else { throw ClientConnectionError.invalidResponse }
                return receipt.fileURL
            }, columnLayout: ResourceBrowserColumnLayout(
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
