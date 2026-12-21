#if os(macOS)
import SwiftUI
import CorptieClientCore

struct ResourceInspector<Associate: View>: View {
    let detail: ClientResourceDetail
    @Binding var version: Int
    let busy: Bool
    let close: () -> Void
    let openSession: (String) -> Void
    let remove: (String) -> Void
    @ViewBuilder let associate: () -> Associate

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("资源信息", bundle: .module).font(.system(size: 14, weight: .semibold))
                    Spacer()
                    Button(action: close) {
                        Image(systemName: "xmark").frame(width: 24, height: 24)
                    }.buttonStyle(.corptieInline).accessibilityLabel("关闭信息")
                }
                if !detail.resource.summary.isEmpty {
                    Text(detail.resource.summary).foregroundStyle(.secondary).textSelection(.enabled)
                }
                metadata
                Divider().padding(.vertical, 5)
                Text("版本历史", bundle: .module).font(.headline)
                ForEach(detail.versions, id: \.version) { entry in
                    versionRow(entry)
                }
                if detail.versionsTruncated {
                    Text("版本选择展示最近 100 版；会话固定引用仍可打开对应历史版本").font(.caption).foregroundStyle(.secondary)
                }
                if let source = detail.resource.sourceSessionId {
                    Divider().padding(.vertical, 5)
                    Text("来源会话", bundle: .module).font(.headline)
                    sessionLink(id: source, title: detail.resource.sourceTitle, pin: nil)
                }
                Divider().padding(.vertical, 5)
                Text("关联会话", bundle: .module).font(.headline)
                if detail.references.allSatisfy({ $0.revokedAt != nil }) {
                    Text("没有显式引用；来源记录不代表已加入模型上下文").font(.caption).foregroundStyle(.secondary)
                }
                ForEach(detail.references.filter { $0.revokedAt == nil }) { ref in
                    referenceRow(ref)
                }
                if detail.referencesTruncated {
                    Text("仅展示最近 100 条引用").font(.caption).foregroundStyle(.secondary)
                }
                associate()
            }
            .padding(18).frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(.system(size: 12.5))
        .frame(width: ResourceLibraryLayout.inspectorWidth)
        .overlay(alignment: .leading) { Divider() }
        .accessibilityIdentifier("resources.inspector")
    }

    private var metadata: some View {
        Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 11) {
            GridRow {
                Text("项目", bundle: .module).foregroundStyle(.secondary)
                Text(detail.resource.catalogProjectName).lineLimit(2)
            }
            if let entry = detail.versions.first(where: { $0.version == version }) {
                GridRow {
                    Text("类型", bundle: .module).foregroundStyle(.secondary)
                    Text(entry.mimeType).lineLimit(2).truncationMode(.middle).help(entry.mimeType)
                }
                GridRow {
                    Text("状态", bundle: .module).foregroundStyle(.secondary)
                    if entry.approvalStatus == "approved" { Text("已批准", bundle: .module) }
                    else if entry.approvalStatus == "draft" { Text("草稿", bundle: .module) }
                    else { Text(entry.approvalStatus) }
                }
            }
            GridRow {
                Text("最近更新", bundle: .module).foregroundStyle(.secondary)
                Text(ConversationTimestampText.shortLabel(createdAt: detail.resource.updatedAt))
            }
        }.padding(.vertical, 4)
    }

    private func versionRow(_ entry: ClientResourceDetail.Version) -> some View {
        Button { version = entry.version } label: {
            HStack(spacing: 9) {
                Text(verbatim: "v\(entry.version)").monospacedDigit()
                Text(ConversationTimestampText.shortLabel(createdAt: entry.createdAt)).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                if entry.isKept == true { Image(systemName: "bookmark.fill").font(.caption) }
                if version == entry.version { Image(systemName: "checkmark") }
            }.frame(minHeight: 24).contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline).disabled(busy)
        .accessibilityAddTraits(version == entry.version ? .isSelected : [])
        .accessibilityIdentifier("resources.version.\(entry.version)")
    }

    private func referenceRow(_ ref: ClientResourceDetail.Reference) -> some View {
        HStack(spacing: 5) {
            if let id = ref.logicalSessionId ?? ref.sessionId {
                let target = detail.targets.first { $0.logicalSessionId == id || $0.id == id }
                sessionLink(id: id, title: target?.title ?? "", pin: ref.version)
            } else {
                Text(verbatim: "v\(ref.version) · \(ref.policy)")
                Spacer(minLength: 0)
            }
            if detail.resource.capabilities.contains("reference") {
                Menu {
                    Button("移除引用", role: .destructive) { remove(ref.id) }
                } label: { Image(systemName: "ellipsis").frame(width: 24, height: 24) }
                .menuIndicator(.hidden).corptieIconMenuStyle().disabled(busy).accessibilityLabel("更多")
            }
        }.help(ref.policy)
    }

    private func sessionLink(id: String, title: String, pin: Int?) -> some View {
        Button { openSession(id) } label: {
            HStack(spacing: 6) {
                Image(systemName: "bubble.left")
                Text(title.isEmpty ? String(localized: "打开会话", bundle: .module) : title)
                    .lineLimit(1).truncationMode(.middle)
                Spacer(minLength: 0)
                if let pin { Text(verbatim: "v\(pin)").foregroundStyle(.secondary).fixedSize() }
                Image(systemName: "arrow.up.right").font(.caption).foregroundStyle(.secondary)
            }.frame(minHeight: 25).contentShape(Rectangle())
        }.buttonStyle(.corptieInline)
    }
}
#endif
