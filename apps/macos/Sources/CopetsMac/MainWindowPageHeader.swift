import SwiftUI
import CorptieConversation

/// Page-level header drawn into the transparent 32pt titlebar strip.
///
/// The console keeps its own two-row sidebar toolbar (`consoleSidebarHeader`);
/// every other top-level tab uses this single surface so the strip is never
/// blank. It is intentionally a thin composition: an icon, a page title and an
/// optional trailing action slot, sized with the same `.titlebar` density as
/// the console controls so the row centers on the traffic lights.
struct MainWindowPageHeader<Actions: View>: View {
    let title: String
    let systemImage: String?
    let titleIdentifier: String?
    @ViewBuilder let actions: Actions

    init(
        title: String,
        systemImage: String? = nil,
        titleIdentifier: String? = nil,
        @ViewBuilder actions: () -> Actions = { EmptyView() }
    ) {
        self.title = title
        self.systemImage = systemImage
        self.titleIdentifier = titleIdentifier
        self.actions = actions()
    }

    var body: some View {
        HStack(spacing: 8) {
            if let systemImage {
                Image(systemName: systemImage)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(.secondary)
                    .frame(width: 20)
            }
            Text(title)
                .font(WorkbenchTypography.font(for: .conversationTitle))
                .lineLimit(1)
                .accessibilityIdentifier(titleIdentifier ?? "main-window.page-header.title")
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            HStack(spacing: 4) {
                actions
            }
            .controlSize(.small)
        }
        // The trailing task-status surface floats above the top-right corner;
        // keep the action slot clear of it.
        .padding(.leading, 16)
        .padding(.trailing, MainWindowLayoutMetrics.taskSurfaceWidth + 24)
        .frame(height: MainWindowLayoutMetrics.titlebarHeight)
        .platformProjectOutlineToolbarDensity(.titlebar)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("main-window.page-header")
    }
}

extension View {
    func mainWindowPageHeader<Header: View>(@ViewBuilder _ header: () -> Header) -> some View {
        VStack(spacing: 0) {
            header()
            self
        }
        .ignoresSafeArea(.container, edges: .top)
    }
}
