import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation

struct MacResourcePage: View {
    @ObservedObject private var sidebar = MainSidebar.shared
    @ObservedObject var router: AppTabRouter
    @ObservedObject private var selection: AppTabSelectionState
    private let directory = AppStateStore.shared.deviceProjects
    @State private var displayedSources: [DesktopManagementSource]?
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
            browser(sources: displayedSources ?? directory.managementSources, width: proxy.size.width)
        }
        .overlay(alignment: .top) {
            let scope = router.resourceScope
            if router.resourceFocus != nil && !directory.managementSources.contains(where: { $0.route.ready && $0.route.scope == scope }) {
                HStack {
                    Text(L10n("资源所属设备未选中或暂不可用"))
                    if let id = directory.registration(for: scope), !directory.selection.includes(id) {
                        Button(L10n("显示该设备")) { directory.include(scope) }.buttonStyle(.corptieAction)
                    }
                    Button { router.setResourceSelection(nil, scope: nil) } label: { Image(systemName: "xmark") }
                        .buttonStyle(.corptieInline).accessibilityLabel(L10n("关闭"))
                }.padding(10).background(WorkbenchStyle.sidebarColor).padding(.top, MainWindowLayoutMetrics.titlebarHeight)
            }
        }
        .onReceive(directory.managementSourceUpdates) { value in
            if displayedSources != value { displayedSources = value }
        }
        .ignoresSafeArea(.container, edges: .top)
    }

    private func browser(sources: [DesktopManagementSource], width: CGFloat) -> some View {
        let metrics = MainHeaderMetrics(available: width, sidebar: sidebar)
        let localFiles = BackendClient.shared.settings?.developmentPreview != true
        let devices = sources.map { source in
            let route = source.route
            return ResourceDevice(key: source.key, name: source.name, badge: source.badge, local: route.local,
                issue: source.issue, projects: route.local ? entities.projects.map { ($0.id, $0.displayName) } : [],
                api: {
                    guard directory.canUse(source) else { throw ClientConnectionError.invalidCredential }
                    if route.local { return ClientResourceAPI(transport: CorptieAppEnvironment.backendTransport, route: .desktop) }
                    guard let transport = route.transport else { throw ClientConnectionError.invalidCredential }
                    return ClientResourceAPI(transport: transport, route: .pairedDevice)
                }, openSession: { id in
                    guard directory.canUse(source) else { return }
                    if let scope = route.scope, let target = directory.presentationID(id, in: scope) {
                        router.openSession(target, source: .deepLink)
                    } else if route.local { router.openSession(id, source: .deepLink) }
                })
        }
        let focus = Binding<ClientResourceFocus?>(get: {
            guard let raw = router.resourceFocus,
                  let device = devices.first(where: { $0.key == (router.resourceScope?.key ?? "local") }),
                  let source = sources.first(where: { $0.key == device.key }), directory.canUse(source) else { return nil }
            return device.scoped(raw)
        }, set: { value in
            guard let value else { router.setResourceSelection(nil, scope: nil); return }
            for device in devices {
                guard let raw = device.raw(value), let source = sources.first(where: { $0.key == device.key }),
                      directory.canUse(source) else { continue }
                router.setResourceSelection(raw, scope: source.route.scope)
                return
            }
        })
        let selected = BackendClient.shared.selectedSession?.projectId
        let project = zip(sources, devices).compactMap { source, device in source.route.rawID(selected).map(device.scoped) }.first
        return ResourceBrowser(focus: focus, active: selection.selectedTab == .resources, devices: devices,
            currentProjectId: project, revealFile: localFiles ? Self.revealFile : nil,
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
    }
}
