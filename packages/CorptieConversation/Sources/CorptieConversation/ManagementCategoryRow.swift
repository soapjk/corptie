#if os(macOS)
import SwiftUI

public struct ManagementCategoryRow: View {
    let title: String
    let systemImage: String
    let isSelected: Bool

    let count: Int?

    public init(title: String, systemImage: String, isSelected: Bool, count: Int? = nil) {
        self.title = title
        self.systemImage = systemImage
        self.isSelected = isSelected
        self.count = count
    }

    public var body: some View {
        HStack(spacing: 10) {
            Image(systemName: systemImage).frame(width: 20)
            Text(title).font(WorkbenchTypography.font(for: .body)).lineLimit(2)
            Spacer(minLength: 0)
            if let count {
                Text(count, format: .number).font(WorkbenchTypography.font(for: .conversationMetadata))
                    .monospacedDigit().foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
        .contentShape(Rectangle())
        .background {
            if isSelected {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.accentColor.opacity(0.12))
            }
        }
    }
}
#endif
